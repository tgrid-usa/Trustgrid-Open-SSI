/** Wallet and OpenID4VC settings for the example app. */
// No wallet key here: the SDK creates a random key on first start and keeps
// it in the device Keychain / Keystore. Never ship a wallet key in app code.
export const WALLET_LABEL = "";

/**
 * X.509 certificates the wallet trusts, PEM or base64 DER: issuer root / IACA
 * certificates (mDoc, x5c-signed SD-JWT VC) and verifier roots (x509 client
 * ids). Loaded on every agent start.
 */
export const TRUSTED_CERTIFICATES: string[] = [];

/**
 * OAuth client registered with the issuer's authorization server, for the
 * OpenID4VCI authorization code flow. The redirect URI uses the app scheme
 * from app.json.
 */
export const OID4VCI_CLIENT_ID = "";
export const OID4VCI_REDIRECT_URI = "";

export const WALLET_KEY = "";

/** Default AnonCreds credential definition for proof requests (dev network). */
export const DEFAULT_CRED_DEF_ID =
  "did:tgrid:trustgrid:dev:KwoKZ5iELWX93Rt8gyurhA/anoncreds/v0/CLAIM_DEF/4082/1.1.4";
