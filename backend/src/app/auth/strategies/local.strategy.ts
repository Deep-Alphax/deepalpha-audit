import { auditBuffer } from '../../../common/audit/audit-buffer';
import { Strategy } from 'passport-local';
import { PassportStrategy } from '@nestjs/passport';
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { AuthService } from '../auth.service';

@Injectable()
export class LocalStrategy extends PassportStrategy(Strategy) {
  constructor(private authService: AuthService) {
    super({
      usernameField: 'email',
      passwordField: 'password',
    });
  }

  async validate(email: string, password: string): Promise<any> {
    if (!email || typeof email !== 'string') {
      throw new UnauthorizedException('Email is required');
    }
    if (!password || typeof password !== 'string') {
      throw new UnauthorizedException('Password is required');
    }

    const user = await this.authService.validateUser(email, password);
    if (!user) {
      // Auditoria: tentativa falha com o e-mail TENTADO (nunca a senha). Autor
      // anônimo — não se sabe quem é; o IP vem do contexto da requisição.
      auditBuffer.push({
        action: 'LOGIN_FAILED',
        anonymous: true,
        meta: { email: email.trim().toLowerCase().slice(0, 200) },
      });
      throw new UnauthorizedException('Invalid credentials');
    }
    return user;
  }
}
