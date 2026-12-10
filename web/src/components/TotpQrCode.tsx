import { QRCodeSVG } from "qrcode.react";

/** The otpauth URL as a QR code for an authenticator app. Drawn in the browser: the URL holds the 2FA secret, so it is never
 * sent to a QR service. Black on white with the full quiet zone in every design, since scanners need that contrast. */
export default function TotpQrCode({ otpauthUrl }: { otpauthUrl: string }) {
  return (
    <QRCodeSVG
      value={otpauthUrl}
      size={200}
      level="M"
      marginSize={4}
      title="QR code for your authenticator app"
      style={{ display: "block", margin: "0 auto 12px", borderRadius: 6, maxWidth: "100%", height: "auto" }}
    />
  );
}
