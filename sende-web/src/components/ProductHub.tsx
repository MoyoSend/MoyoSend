import { useState, type FormEvent } from "react";
import { api } from "../api/client";

type Features = { sendMoney: boolean; wallet: boolean; bills: boolean; esim: boolean };

interface Props {
  features: Features;
  userEmail?: string;
  onOpenBills: (type?: "AIRTIME" | "DATA" | "ELECTRICITY" | "TV" | "ESIM") => void;
  onOpenSend: () => void;
}

type WaitlistFeature = "SEND_MONEY" | "ESIM";

export default function ProductHub({ features, userEmail, onOpenBills, onOpenSend }: Props) {
  const [waitlistFor, setWaitlistFor] = useState<WaitlistFeature | null>(null);
  const [email, setEmail] = useState(userEmail ?? "");
  const [joined, setJoined] = useState<Set<WaitlistFeature>>(new Set());
  const [error, setError] = useState("");

  async function submitWaitlist(e: FormEvent) {
    e.preventDefault();
    if (!waitlistFor) return;
    setError("");
    try {
      await api.joinWaitlist(email, waitlistFor);
      setJoined((prev) => new Set(prev).add(waitlistFor));
      setWaitlistFor(null);
    } catch {
      setError("Couldn't join the waitlist. Please check your email and try again.");
    }
  }

  const tiles: { key: string; icon: string; title: string; desc: string; action: () => void; soon?: boolean }[] = [
    {
      key: "airtime",
      icon: "📱",
      title: "Airtime",
      desc: "Top up any Nigerian number",
      action: () => onOpenBills("AIRTIME"),
      soon: !features.bills,
    },
    {
      key: "data",
      icon: "📶",
      title: "Data bundles",
      desc: "MTN, Glo, Airtel, 9mobile",
      action: () => onOpenBills("DATA"),
      soon: !features.bills,
    },
    {
      key: "electricity",
      icon: "💡",
      title: "Electricity",
      desc: "Pay light bills for family",
      action: () => onOpenBills("ELECTRICITY"),
      soon: !features.bills,
    },
    {
      key: "tv",
      icon: "📺",
      title: "TV",
      desc: "DStv, GOtv, StarTimes",
      action: () => onOpenBills("TV"),
      soon: !features.bills,
    },
    {
      key: "esim",
      icon: "🌍",
      title: "Travel eSIM",
      desc: "Data for 150+ countries",
      action: features.esim ? () => onOpenBills("ESIM") : () => setWaitlistFor("ESIM"),
      soon: !features.esim,
    },
    {
      key: "send",
      icon: "💸",
      title: "Send money",
      desc: features.sendMoney ? "Send to Africa" : "Coming soon",
      action: features.sendMoney ? onOpenSend : () => setWaitlistFor("SEND_MONEY"),
      soon: !features.sendMoney,
    },
  ];

  return (
    <section>
      <h2>Send more than money</h2>
      <p className="muted">Pay for what your family needs back home, in a few taps.</p>

      <div className="hub-grid">
        {tiles.map((t) => {
          const feature: WaitlistFeature | null = t.key === "esim" ? "ESIM" : t.key === "send" ? "SEND_MONEY" : null;
          const alreadyJoined = feature ? joined.has(feature) : false;
          return (
            <button
              key={t.key}
              className={t.soon ? "hub-tile hub-tile-soon" : "hub-tile"}
              onClick={t.soon && !feature ? undefined : t.action}
              disabled={t.soon && !feature}
            >
              <span className="hub-icon">{t.icon}</span>
              <strong>{t.title}</strong>
              <span className="muted">{t.desc}</span>
              {t.soon && (
                <span className="badge">{alreadyJoined ? "You're on the list" : feature ? "Join waitlist" : "Coming soon"}</span>
              )}
            </button>
          );
        })}
      </div>

      {waitlistFor && (
        <form className="hub-waitlist" onSubmit={submitWaitlist}>
          <p>
            {waitlistFor === "SEND_MONEY"
              ? "Money transfer is launching soon. Leave your email and we'll tell you first."
              : "Travel eSIMs are launching soon. Leave your email and we'll tell you first."}
          </p>
          <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" />
          <button className="btn-primary" type="submit">
            Notify me
          </button>
          <button type="button" className="link-button" onClick={() => setWaitlistFor(null)}>
            Cancel
          </button>
          {error && <p className="error">{error}</p>}
        </form>
      )}
    </section>
  );
}
