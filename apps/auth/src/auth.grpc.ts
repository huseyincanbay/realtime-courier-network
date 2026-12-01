import { Controller } from '@nestjs/common';
import { GrpcMethod } from '@nestjs/microservices';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { ROLE_TO_INT, UserRole } from '@rcn/types';
import { RedisService } from './redis.service';

interface ValidateTokenRequest {
  token: string;
  service_token: string;
}

interface TokenClaims {
  sub: string;
  email: string;
  role: UserRole;
  jti: string;
}

function refused(error: string) {
  return { valid: false, user: null, error, unavailable: false };
}

@Controller()
export class AuthGrpcController {
  constructor(
    private readonly jwt: JwtService,
    private readonly redis: RedisService,
    private readonly config: ConfigService,
  ) {}

  @GrpcMethod('AuthService', 'ValidateToken')
  async validateToken(data: ValidateTokenRequest) {
    if (data.service_token !== this.config.get('app').interServiceSecret) {
      return refused('invalid service token');
    }
    let claims: TokenClaims;
    try {
      claims = this.jwt.verify<TokenClaims>(data.token);
    } catch {
      return refused('invalid token');
    }
    const blocked = await this.redis.isBlocked(claims.jti).catch(() => null);
    if (blocked === null) return { ...refused('token check unavailable'), unavailable: true };
    if (blocked) return refused('token revoked');
    return {
      valid: true,
      user: {
        user_id: claims.sub,
        email: claims.email,
        role: ROLE_TO_INT[claims.role],
      },
      error: '',
      unavailable: false,
    };
  }
}
