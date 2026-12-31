/* eslint-disable */
import type { Response } from 'express';
import { Router } from 'express';
import { authenticate } from '../../middleware/auth.middleware';
import { requireMutationEnvelope } from '../../middleware/mutation.middleware';
import { resolveTenantId } from '../../middleware/tenant.middleware';
import { AppError } from '../../shared/errors/AppError';
import { ErrorCode } from '../../shared/errors/error-codes';
import * as kitchenService from './kitchen.service';
import * as ordersService from '../orders/orders.service';
import * as ordersRepo from '../orders/orders.repository';
import { updateMutationAuditStatus } from '../idempotency/mutation-audit.repository';
import type { KitchenOrderStatus } from './kitchen.repository';

import { requestIdempotency } from '../../middleware/idempotency.middleware';

const router: Router = Router({ mergeParams: true });

function formatMutationResponse(res: Response, status: number, data: any, ctx: any) {
  res.status(status).json({
    success: true,
    data,
    mutation_ack: {
      mutation_id: ctx.mutation_id,
      acknowledged_at: new Date().toISOString(),
      server_cart_revision: ctx.expected_cart_revision,
    }
  });
}

router.post('/', authenticate, requireMutationEnvelope(), requestIdempotency(), async (req: any, res: Response, next: any) => {
  const payload = req.body.payload || req.body;
  console.log('MUTATION RECEIVED:', JSON.stringify(payload.type));
  console.log('SESSION ID:', req.mutationContext?.session_id);
  console.log('RUNTIME SESSION:', payload.runtimeSessionId);
  
  const ctx = req.mutationContext!;
  try {
    const tenantId = resolveTenantId(req);
    if (!tenantId) {
      throw new AppError('Missing tenant context.', 400, ErrorCode.BAD_REQUEST);
    }
    const payload = req.body.payload || req.body;
    const { type, orderId } = payload;
    if (!orderId) {
      throw new AppError('orderId is required in mutation payload', 400, ErrorCode.VALIDATION_ERROR);
    }

    let ticket;
    let targetStatus: KitchenOrderStatus | null = null;

    if (type === 'KITCHEN_MARK_PREPARING') {
      targetStatus = 'preparing';
    } else if (type === 'KITCHEN_MARK_READY') {
      targetStatus = 'ready';
    } else if (type === 'KITCHEN_BUMP_TICKET') {
      targetStatus = 'delivered';
    } else if (type === 'KITCHEN_RECALL_TICKET') {
      targetStatus = 'preparing';
    } else if (type === 'KITCHEN_REJECT_ORDER') {
       console.log('\n=========================================');
       console.log('CANCEL REQUEST');
       console.log('→ mutation ID:', ctx.mutation_id);
       console.log('→ received ticketId:', orderId);
       
       const ticketDetails = await kitchenService.getKitchenOrderTicket(tenantId, orderId);
       if (!ticketDetails) {
         console.log('→ ticket not found');
         throw new AppError('Ticket not found', 404, ErrorCode.NOT_FOUND);
       }
       console.log('→ parent order ID:', ticketDetails.order_id);
       console.log('→ current ticket status:', ticketDetails.status);

       if (ticketDetails.status === 'cancelled') {
         console.log('→ already cancelled ticket. Resolving.');
         void updateMutationAuditStatus(ctx.mutation_id, 'ACKNOWLEDGED');
         return formatMutationResponse(res, 200, { ticket: ticketDetails }, ctx);
       }

       const order = await ordersRepo.getOrderById(tenantId, ticketDetails.order_id);
       if (!order) throw new AppError('Parent order not found', 404, ErrorCode.NOT_FOUND);
       console.log('→ parent order status BEFORE:', order.status);

       const TERMINAL_STATES = ['completed', 'delivered', 'cancelled'];
       if (TERMINAL_STATES.includes(order.status)) {
         console.log('→ parent order already in terminal state:', order.status);
         void updateMutationAuditStatus(ctx.mutation_id, 'ACKNOWLEDGED');
         return res.status(200).json({
           success: true,
           already_resolved: true,
           final_status: order.status,
           message: `Order was already ${order.status} — removing from kitchen display`,
           mutation_ack: {
             mutation_id: ctx.mutation_id,
             acknowledged_at: new Date().toISOString(),
             server_cart_revision: ctx.expected_cart_revision,
           }
         });
       }

       console.log('→ Executing transitionOrderStatus to cancelled...');
       const parentOrder = await ordersService.transitionOrderStatus({
         tenantId,
         orderId: ticketDetails.order_id,
         targetStatus: 'cancelled',
         versionNum: order.version_num, 
         userId: req.context?.id,
         reason: 'Rejected by Kitchen',
         additionalFields: { cancellation_reason: 'Rejected by Kitchen' }
       });
       console.log('→ DB status after mutation:', parentOrder.status);

       ticket = await kitchenService.getKitchenOrderTicket(tenantId, orderId);
       console.log('→ Kitchen ticket status after mutation:', ticket.status);
       
       console.log('=========================================\n');
       
       void updateMutationAuditStatus(ctx.mutation_id, 'ACKNOWLEDGED');
       return formatMutationResponse(res, 200, { order: parentOrder, ticket }, ctx);
    } else {
       throw new AppError(`Unknown mutation type: ${type}`, 400, ErrorCode.VALIDATION_ERROR);
    }

    if (targetStatus) {
       const currentTicket = await kitchenService.getKitchenOrderTicket(tenantId, orderId);
       if (!currentTicket) throw new AppError('Ticket not found', 404, ErrorCode.NOT_FOUND);

       let isIdempotent = false;
       if (currentTicket.status === targetStatus) {
         isIdempotent = true;
       } else if (targetStatus === 'ready' && currentTicket.status === 'delivered') {
         isIdempotent = true;
       } else if (type === 'KITCHEN_MARK_PREPARING' && (currentTicket.status === 'ready' || currentTicket.status === 'delivered')) {
         isIdempotent = true;
       }

       if (isIdempotent) {
         void updateMutationAuditStatus(ctx.mutation_id, 'ACKNOWLEDGED');
         return formatMutationResponse(res, 200, { ticket: currentTicket }, ctx);
       }

       ticket = await kitchenService.transitionKitchenOrderStatus({
         tenantId,
         ticketId: orderId,
         targetStatus,
         versionNum: currentTicket.version_num, 
         userId: req.context?.id,
       });
    }

    void updateMutationAuditStatus(ctx.mutation_id, 'ACKNOWLEDGED');
    formatMutationResponse(res, 200, { ticket }, ctx);
  } catch (err: any) {
    void updateMutationAuditStatus(ctx.mutation_id, 'FAILED_FATAL', err.message);
    next(err);
  }
});

export { router as mutationsRouter };
