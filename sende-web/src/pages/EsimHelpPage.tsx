import { Link } from "react-router-dom";

export default function EsimHelpPage() {
  return (
    <div className="auth-page" style={{ alignItems: "flex-start" }}>
      <div className="auth-card" style={{ maxWidth: 760, margin: "32px auto", textAlign: "left" }}>
        <Link to="/" className="link-button">
          ← Back to MoyoSend
        </Link>
        <h1>How to install your travel eSIM</h1>
        <p>
          Install your eSIM before you travel, on Wi-Fi. It takes about two minutes. You can install it at home and
          switch it on when you land.
        </p>

        <h3>Before you start</h3>
        <p>
          Your phone must support eSIM and be network-unlocked. Most iPhones from the XS (2018) onward and most recent
          Samsung Galaxy and Google Pixel phones work. You need an internet connection (Wi-Fi) for the install.
        </p>

        <h3>iPhone</h3>
        <p>1. Open your install link from MoyoSend Bill history, or scan the QR code from another screen.</p>
        <p>2. Go to Settings, then Mobile Service (or Cellular), then Add eSIM. Choose Use QR Code if asked.</p>
        <p>3. Follow the prompts and label the plan "Travel".</p>
        <p>4. Keep your normal line as the default for calls and messages. Set the travel eSIM for Mobile Data.</p>
        <p>5. When you land, open Settings, Mobile Service, tap your travel eSIM, and turn on Data Roaming.</p>

        <h3>Android (Samsung, Pixel and others)</h3>
        <p>1. Open your install link or scan the QR code from another screen.</p>
        <p>
          2. Or go to Settings, then Connections (or Network and internet), then SIMs, then Add eSIM, then Scan QR code.
          Menu names vary by phone.
        </p>
        <p>3. Follow the prompts to download and add the plan.</p>
        <p>4. Set the travel eSIM as your mobile data SIM, and turn on Data Roaming for it when you arrive.</p>

        <h3>If it does not work</h3>
        <p>
          Check that the phone is unlocked, that you are on Wi-Fi, and that the eSIM has not already been installed
          (a QR code can be used only once). Restart the phone and try again. If it still fails, contact us from your
          account and quote your order.
        </p>
        <p className="muted">
          Your plan starts counting when you first connect to a network in the destination country, not when you
          install it. Do not delete the eSIM before your trip ends.
        </p>
      </div>
    </div>
  );
}
