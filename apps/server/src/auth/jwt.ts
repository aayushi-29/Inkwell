import { SignJWT, jwtVerify } from 'jose';

export interface AccessClaims {
  sub: string;
  name: string;
  email: string;
  /** Token version: must match users.token_version, so a bump revokes every token. */
  tv: number;
}

export class TokenService {
  private readonly key: Uint8Array;
  constructor(
    secret: string,
    private readonly ttl = '1h',
  ) {
    this.key = new TextEncoder().encode(secret);
  }

  sign(c: AccessClaims): Promise<string> {
    return new SignJWT({ name: c.name, email: c.email, tv: c.tv })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(c.sub)
      .setIssuedAt()
      .setIssuer('inkwell')
      .setAudience('inkwell-api')
      .setExpirationTime(this.ttl)
      .sign(this.key);
  }

  async verify(token: string): Promise<AccessClaims> {
    const { payload } = await jwtVerify(token, this.key, {
      algorithms: ['HS256'],
      issuer: 'inkwell',
      audience: 'inkwell-api',
    });
    if (typeof payload.sub !== 'string') throw new Error('bad token');
    if (typeof payload.tv !== 'number') throw new Error('bad token');
    return { sub: payload.sub, name: String(payload.name ?? ''), email: String(payload.email ?? ''), tv: payload.tv };
  }
}
