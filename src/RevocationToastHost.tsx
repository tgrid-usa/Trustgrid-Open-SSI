import { useRef } from "react";
import {
  TGDidComm,
  useMobileAgent,
  useOnCredentialRevoked,
  type CredentialRevocationSource,
  type CredentialRevokedListener,
} from "@tgrid-usa/trustgrid-ssi-sdk";
import Toast, { type ToastHandle } from "./Toast";

const TOAST_DURATION_MS = 4000;

type RevokedRecord = Parameters<CredentialRevokedListener>[0];

const credentialName = (record: RevokedRecord) =>
  record.credentialAttributes?.find((a) => a.name === "name")?.value ??
  record.id.slice(0, 8);

const revokedMessage = (
  record: RevokedRecord,
  source: CredentialRevocationSource,
) => {
  const comment = record.revocationNotification?.comment;
  const detail =
    source === "ledger"
      ? " (detected on ledger)"
      : comment
        ? `: ${comment}`
        : "";
  return `Credential "${credentialName(record)}" was revoked by the issuer${detail}`;
};

function RevocationToast() {
  const toastRef = useRef<ToastHandle>(null);

  // Fires for issuer notifications and for ledger checks, including the SDK's
  // automatic check on startup and when the app returns to the foreground.
  useOnCredentialRevoked((record, source) => {
    toastRef.current?.show(revokedMessage(record, source), TOAST_DURATION_MS);
  });

  return <Toast ref={toastRef} />;
}

/**
 * Shows a toast on any screen when a credential is revoked. Renders nothing
 * until the agent is initialized, since the credential hooks need it.
 */
export default function RevocationToastHost() {
  const { isInitialized } = useMobileAgent();
  if (!isInitialized) return null;

  return (
    <TGDidComm.TGDidCommProviders>
      <RevocationToast />
    </TGDidComm.TGDidCommProviders>
  );
}
