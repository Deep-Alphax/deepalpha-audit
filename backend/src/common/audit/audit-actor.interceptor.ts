import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import type { Observable } from 'rxjs';
import { setAuditActor } from './audit-context';

/**
 * Completa o AUTOR no contexto de auditoria. Interceptors rodam DEPOIS dos
 * guards, então aqui o JwtAuthGuard já pôs o usuário em `req.user` — coisa que
 * o middleware (que abre o contexto, antes dos guards) ainda não sabia.
 */
@Injectable()
export class AuditActorInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() === 'http') {
      const req = context
        .switchToHttp()
        .getRequest<{
          user?: { id?: string; email?: string; role?: string };
        }>();
      setAuditActor(req.user);
    }
    return next.handle();
  }
}
