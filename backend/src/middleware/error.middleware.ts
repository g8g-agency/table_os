/* eslint-disable */
import type { Request, Response, NextFunction } from 'express';
import { AppError } from '../shared/errors/AppError';
import { ErrorCode } from '../shared/errors/error-codes';
import { ResponseFormatter } from '../shared/utils/response-formatter';
import { logger } from '../shared/utils/logger';
import { Sentry } from '../config/sentry';

/**
 * Centralized error handling middleware.
 */
export const errorMiddleware = (
  err: Error | AppError | any,
  req: Request,
  res: Response,
  _next: NextFunction
) => {
  let statusCode = 500;
  let errorCode = ErrorCode.INTERNAL_SERVER_ERROR;
  let message = 'Internal Server Error';
  let details = undefined;

  if (err instanceof AppError || err.isOperational) {
    statusCode = err.statusCode || 500;
    errorCode = err.code as ErrorCode;
    message = err.message;
    details = err.fields ?? err.details;
  } else if (err.name === 'ZodError') {
    statusCode = 422;
    errorCode = ErrorCode.VALIDATION_ERROR;
    message = 'Validation failed';
    details = err.errors;
  }

  // Attach original error to response so pino-http onResFinished logs the genuine exception
  (res as any).err = err;

  const correlationId = (req.headers['x-request-id'] as string) || (req as any).id || (res as any).getHeader?.('x-request-id');

  // Log error — NEVER include req.body (may contain passwords/PII)
  if (statusCode >= 500) {
    Sentry.withScope((scope) => {
      scope.setTag("service", "backend");

      const anyReq = req as any;
      const tenantId = anyReq.context?.tenantId || anyReq.qrSession?.tenantId || anyReq.tenantId;
      const branchId = anyReq.context?.branchIds?.[0] || anyReq.qrSession?.branchId || anyReq.branchId;
      const requestId = (req.headers['x-request-id'] as string) || req.id;
      const hasQrSession = Boolean(req.headers['x-qr-session-token']);

      const user = anyReq.context || anyReq.user || anyReq.staff || anyReq.auth;
      const userId = user?.userId || user?.id || user?.sub;
      const userRole = user?.role || user?.user_role;
      const staffId = user?.staff_id || (userRole ? userId : undefined);
      const staffName = user?.full_name || user?.name || user?.username;

      const orderId = anyReq.params?.orderId || anyReq.body?.orderId || anyReq.body?.order_id;
      const tableId = anyReq.params?.tableId || anyReq.body?.tableId || anyReq.body?.table_id;

      let authType = 'Unauthenticated';
      if (hasQrSession) authType = 'QR';
      else if (userRole === 'RESTAURANT_ADMIN' || userRole === 'SUPER_ADMIN') authType = 'Admin';
      else if (staffId || userId) authType = 'Staff';

      if (tenantId) scope.setTag('tenant_id', String(tenantId));
      if (branchId) scope.setTag('branch_id', String(branchId));
      if (staffId) scope.setTag('staff_id', String(staffId));
      if (userRole) scope.setTag('user_role', String(userRole));
      if (requestId) scope.setTag('request_id', String(requestId));
      scope.setTag('route', req.route?.path || req.path);

      scope.setContext('Request', {
        method: req.method,
        url: req.originalUrl,
        ip: req.ip,
        user_agent: req.headers['user-agent'],
        request_id: requestId ? String(requestId) : undefined,
      });

      if (tenantId || branchId) {
        scope.setContext('Restaurant', { tenant_id: tenantId, branch_id: branchId });
      }

      if (userId || userRole) {
        scope.setContext('Authentication', { user_id: userId, role: userRole, auth_type: authType });
      }

      if (orderId || tableId || hasQrSession) {
        scope.setContext('Order', { order_id: orderId, table_id: tableId, has_qr_session: hasQrSession });
      }

      if (userId) {
        scope.setUser({ id: userId, username: staffName ?? undefined });
      }

      Sentry.captureException(err);
    });

    logger.error({ 
      correlationId,
      errorName: err.name || 'Error',
      errorMessage: err.message,
      errorCode,
      statusCode,
      stack: err.stack,
      req: { method: req.method, url: req.url }
    }, 'Unhandled Exception');
  } else {
    logger.warn({ 
      correlationId,
      errorName: err.name || 'Error',
      errorMessage: message,
      errorCode,
      statusCode,
      details, 
      req: { method: req.method, url: req.url } 
    }, 'Operational Error');
  }

  const response = ResponseFormatter.error(
    errorCode,
    message,
    details,
    err.stack
  );

  res.status(statusCode).json(response);
};
