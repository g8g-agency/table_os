/* eslint-disable */
import { WebSocketServer, WebSocket } from 'ws';
import type { IncomingMessage } from 'http';
import crypto from 'crypto';
import { logger } from '../../shared/utils/logger';
import { RuntimeAuthService } from '../auth/services/runtime-auth.service';
import { validateSessionToken } from '../tables/qr/qr.service';
import { validateAccessToken } from '../auth/services/auth.service';
import { supabaseAdmin } from '../../config/supabase';
import { logTransportAudit } from './transport-audit.repository';
import type { ConnectionIdentity, EventEnvelope } from './transport.contracts';

// ============================================================
// Deterministic Transport Governance (Single Node)
// ============================================================

export class WebSocketManager {
  private static instance: WebSocketManager;
  private wss: WebSocketServer;
  
  // Connection Registry: branch_id -> Set<WebSocket>
  private branchChannels: Map<string, Set<WebSocket>> = new Map();
  
  // Deterministic Sequencing: branch_id -> current_sequence
  private branchSequencers: Map<string, number> = new Map();
  
  // Server Epoch: Determines sequence reset boundaries
  private serverEpoch: number = Date.now();
  
  // Heartbeat interval handle
  private heartbeatInterval!: NodeJS.Timeout;

  private constructor() {
    this.wss = new WebSocketServer({ noServer: true });
    this.setupHeartbeat();
  }

  public static getInstance(): WebSocketManager {
    if (!WebSocketManager.instance) {
      WebSocketManager.instance = new WebSocketManager();
    }
    return WebSocketManager.instance;
  }

  /**
   * Main entry point from the HTTP server upgrade hook.
   * Handles strict authentication and transport identity generation.
   *
   * Auth chain (same as HTTP auth middleware):
   *   Tier 1: Runtime JWT   — Staff after clock-in
   *   Tier 2: Supabase JWT  — Staff before full exchange / Admin app
   *   Tier 3: QR Session    — Customer ordering via QR code
   */
  public async handleUpgrade(req: IncomingMessage, socket: any, head: Buffer): Promise<void> {
    try {
      // 1. Authenticate via Protocol Header
      const protocolHeader = req.headers['sec-websocket-protocol'];
      if (!protocolHeader) {
        throw new Error('Missing Sec-WebSocket-Protocol');
      }

      // Format is usually "token" or "Bearer, token"
      const parts = protocolHeader.split(',').map(p => p.trim());
      const token = parts[parts.length - 1]; // Pick the actual token

      let identity: Partial<ConnectionIdentity> = {};

      try {
        // Tier 1: Runtime JWT (Staff after successful clock-in exchange)
        const payload = RuntimeAuthService.verifyRuntimeSession(token);
        identity = {
          tenant_id: payload.tenant_id,
          branch_id: payload.branch_id,
          session_id: payload.session_id,
          user_id: payload.sub,
        };
      } catch (_runtimeErr) {
        try {
          // Tier 2: Supabase platform JWT (Staff when runtime exchange not yet done, or Admin app)
          const validation = await validateAccessToken(token);
          // branchId may come from JWT app_metadata or from the URL query param (?branchId=xxx)
          const urlBranchId = req.url
            ? new URL(req.url, `http://${req.headers.host}`).searchParams.get('branchId') ?? undefined
            : undefined;
          const resolvedBranchId = validation.branch_ids?.[0] || urlBranchId;
          if (validation.valid && validation.tenant_id && resolvedBranchId) {
            if (!validation.branch_ids?.includes(resolvedBranchId)) {
              const { data: branchRow } = await supabaseAdmin
                .from('branches')
                .select('id')
                .eq('id', resolvedBranchId)
                .eq('tenant_id', validation.tenant_id)
                .maybeSingle();
              if (!branchRow) {
                throw new Error('Branch does not belong to authenticated tenant');
              }
            }
            identity = {
              tenant_id: validation.tenant_id,
              branch_id: resolvedBranchId,
              user_id: validation.user_id ?? undefined,
            };
          } else {
            throw new Error('Supabase token missing tenant/branch context');
          }
        } catch (_supabaseErr) {
          // Tier 3: QR Session token (Customer ordering via QR)
          const qrSession = await validateSessionToken(token);
          identity = {
            tenant_id: qrSession.tenant_id,
            branch_id: qrSession.branch_id,
            session_id: qrSession.id,
          };
        }
      }

      // 2. Generate Transport Identity
      const connectionId = crypto.randomUUID();
      const streamInstanceId = crypto.randomUUID();
      
      const fullIdentity: ConnectionIdentity = {
        connection_id: connectionId,
        stream_instance_id: streamInstanceId,
        tenant_id: identity.tenant_id!,
        branch_id: identity.branch_id!,
        session_id: identity.session_id,
        user_id: identity.user_id,
        connected_at: new Date().toISOString(),
      };

      // 3. Upgrade Connection
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.initializeConnection(ws, fullIdentity);
      });

    } catch (err: any) {
      logger.warn({ err: err.message }, '[Transport] Unauthorized upgrade attempt');
      void logTransportAudit({
        connection_id: 'unknown',
        stream_instance_id: 'unknown',
        event_type: 'AUTH_FAIL',
        reason: err.message
      });
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
    }
  }

  /**
   * Initializes the WebSocket connection lifecycle.
   */
  public initializeConnection(ws: WebSocket, identity: ConnectionIdentity): void {
    // 1. Attach identity & heartbeat state
    (ws as any).identity = identity;
    (ws as any).isAlive = true;

    // 2. Register to Branch Channel
    if (!this.branchChannels.has(identity.branch_id)) {
      this.branchChannels.set(identity.branch_id, new Set());
      this.branchSequencers.set(identity.branch_id, 0); // Initialize sequencer
    }
    this.branchChannels.get(identity.branch_id)!.add(ws);

    // 3. Log Audit
    void logTransportAudit({
      ...identity,
      event_type: 'CONNECT'
    });

    // 4. Frame Listeners
    ws.on('error', (err) => {
      logger.warn({ err: err.message, identity }, '[Transport] Socket error');
    });

    ws.on('pong', () => {
      (ws as any).isAlive = true;
    });

    ws.on('message', (data: Buffer) => {
      (ws as any).isAlive = true;
      (ws as any).missedPings = 0;
      this.handleClientFrame(ws, identity, data);
    });

    ws.on('close', () => {
      this.branchChannels.get(identity.branch_id)?.delete(ws);
      void logTransportAudit({
        ...identity,
        event_type: 'DISCONNECT'
      });
    });
  }

  /**
   * Handles incoming client frames (SYNC, ACK, ping, pong).
   */
  private handleClientFrame(ws: WebSocket, identity: ConnectionIdentity, data: Buffer): void {
    try {
      const frame = JSON.parse(data.toString());
      
      if (frame.type === 'SYNC') {
        const lastSeq = frame.last_sequence || 0;
        logger.info({ identity, lastSeq }, '[Transport] Client SYNC negotiated');
        // Currently we do not implement the full replay engine, but we log it.
      } else if (frame.type === 'ACK') {
        // Acknowledge delivery logic (optional, for observability)
      } else if (frame.type === 'ping') {
        // Application-level heartbeat from Flutter client — respond with pong
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
        (ws as any).isAlive = true;
      } else if (frame.type === 'pong') {
        // Flutter app responded to our server_ping — mark connection alive
        (ws as any).isAlive = true;
      } else {
        logger.warn({ identity, frame }, '[Transport] Unknown frame received');
      }
    } catch (err) {
      logger.error({ err, identity }, '[Transport] Malformed frame received');
    }
  }

  /**
   * Deterministic Broadcast to a specific branch.
   * Automatically assigns monotonic sequence numbers and server epoch.
   */
  public broadcastToBranch(
    branchId: string,
    eventSource: EventEnvelope['event_source'],
    streamType: string,
    eventType: string,
    payload: any
  ): void {
    const channel = this.branchChannels.get(branchId);
    if (!channel || channel.size === 0) return; // No active listeners

    // Monotonic Sequencing
    const currentSeq = this.branchSequencers.get(branchId) || 0;
    const nextSeq = currentSeq + 1;
    this.branchSequencers.set(branchId, nextSeq);

    // Envelope Assembly
    let sampleWs: any = Array.from(channel)[0];
    const tenantId = sampleWs.identity.tenant_id;

    const envelope: EventEnvelope = {
      event_id: crypto.randomUUID(),
      event_sequence: nextSeq,
      server_epoch: this.serverEpoch,
      event_source: eventSource,
      tenant_id: tenantId,
      branch_id: branchId,
      stream_type: streamType,
      event_type: eventType,
      occurred_at: new Date().toISOString(),
      payload,
      replay_cursor: nextSeq.toString(),
    };

    const rawMsg = JSON.stringify(envelope);
    let sent = 0;
    let skipped = 0;

    const payloadSessionId = payload?.session_id || payload?.guest_session_id;
    channel.forEach((ws) => {
      if (ws.readyState !== WebSocket.OPEN) {
        skipped++;
        return;
      }
      const wsId: ConnectionIdentity | undefined = (ws as any).identity;
      // Do not broadcast other tables'/staff events to anonymous QR customer sockets.
      const isQrSocket = Boolean(wsId && !wsId.user_id && wsId.session_id);
      if (isQrSocket && wsId!.session_id !== payloadSessionId) {
        skipped++;
        return;
      }
      ws.send(rawMsg, (sendErr) => {
        if (sendErr) {
          logger.warn({ err: sendErr.message, connectionId: wsId?.connection_id }, '[Transport] Send error');
        }
      });
      sent++;
    });

    logger.info({ branchId, eventType, sent, skipped }, '[Transport] Broadcast dispatched');
  }

  /**
   * Heartbeat reaping mechanism.
   * Runs every 30 seconds to clean up dead connections.
   * Uses application-level ping (not protocol-level ws.ping()) to avoid
   * Flutter's web_socket_channel misinterpreting protocol PING frames.
   */
  private setupHeartbeat(): void {
    this.heartbeatInterval = setInterval(() => {
      this.branchChannels.forEach((clients, _branchId) => {
        clients.forEach((ws: any) => {
          if (ws.isAlive === false) {
            ws.missedPings = (ws.missedPings || 0) + 1;
            // Allow up to 2 missed ping cycles (60s) before terminating
            if (ws.missedPings >= 2) {
              void logTransportAudit({
                ...ws.identity,
                event_type: 'STALE_HEARTBEAT'
              });
              return ws.terminate();
            }
          } else {
            ws.missedPings = 0;
          }

          ws.isAlive = false;
          // Use application-level ping so Flutter clients can handle it properly
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'server_ping' }));
          }
        });
      });
    }, 30000);
  }

  /**
   * Graceful shutdown logic.
   */
  public async shutdown(): Promise<void> {
    clearInterval(this.heartbeatInterval);
    this.branchChannels.forEach((clients) => {
      clients.forEach((ws) => {
        // 1012 = Service Restart
        ws.close(1012, 'Server Restart');
      });
    });
    this.branchChannels.clear();
  }
}
