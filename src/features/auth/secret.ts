const secret = process.env.AUTH_SECRET;
if (!secret) {
  throw new Error("AUTH_SECRET must be set");
}

/** Signs and verifies session cookies, in auth and in the proxy. */
export const AUTH_SECRET: string = secret;
