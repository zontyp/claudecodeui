// jsonwebtoken ships without types and the project does not depend on
// @types/jsonwebtoken; this declares only the calls the nodes module makes.
declare module 'jsonwebtoken' {
  type SignOptions = { expiresIn?: string | number };

  function sign(payload: Record<string, unknown>, secret: string, options?: SignOptions): string;
  function verify(token: string, secret: string): unknown;

  const jwt: { sign: typeof sign; verify: typeof verify };
  export default jwt;
}
