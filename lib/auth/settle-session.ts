import { SignJWT, jwtVerify, type JWTPayload } from "jose";
import { cookies } from "next/headers";

const COOKIE_NAME = "settle_session";

/** Only used outside production, so local development works without setup. */
const DEV_FALLBACK_SECRET = "settle-dev-only-secret-not-for-production";

let cachedSecret: Uint8Array | null = null;

/**
 * Signing key of the subcontractor portal session.
 *
 * In production SETTLE_JWT_SECRET is mandatory (min. 32 characters): with a
 * well-known fallback anyone could forge a session for any contract. Without
 * it, sign-in fails and every existing session is rejected (fail closed).
 */
function getSettleSecret(): Uint8Array {
  if (cachedSecret) return cachedSecret;
  const configured = process.env.SETTLE_JWT_SECRET;
  if (configured && configured.length >= 32) {
    cachedSecret = new TextEncoder().encode(configured);
    return cachedSecret;
  }
  if (process.env.NODE_ENV !== "production") {
    cachedSecret = new TextEncoder().encode(configured || DEV_FALLBACK_SECRET);
    return cachedSecret;
  }
  throw new Error("SETTLE_JWT_SECRET is not set or shorter than 32 characters");
}

export interface SettleSessionPayload extends JWTPayload {
  contractId: number;
  partnerId: number;
  token: string;
}

/** Create a signed JWT for the settle session. Expires in 24 hours. */
export async function createSettleSession(
  contractId: number,
  partnerId: number,
  token: string
): Promise<string> {
  return new SignJWT({ contractId, partnerId, token })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("24h")
    .sign(getSettleSecret());
}

/** Verify and decode the settle session JWT. Returns null if invalid. */
export async function verifySettleSession(
  jwt: string
): Promise<SettleSessionPayload | null> {
  try {
    const { payload } = await jwtVerify(jwt, getSettleSecret(), { algorithms: ["HS256"] });
    return payload as SettleSessionPayload;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("SETTLE_JWT_SECRET")) {
      console.error(error.message);
    }
    return null;
  }
}

/** Read the settle_session cookie and return the verified payload. */
export async function getSettleSession(): Promise<SettleSessionPayload | null> {
  const cookieStore = await cookies();
  const jwt = cookieStore.get(COOKIE_NAME)?.value;
  if (!jwt) return null;
  return verifySettleSession(jwt);
}

/**
 * Require a valid settle session. Throws if not authenticated.
 * Returns the verified payload with contractId and partnerId.
 */
export async function requireSettleSession(): Promise<SettleSessionPayload> {
  const session = await getSettleSession();
  if (!session) {
    throw new Error("SETTLE_UNAUTHORIZED");
  }
  return session;
}
