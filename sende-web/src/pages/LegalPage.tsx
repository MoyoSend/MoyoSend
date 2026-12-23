import { Link } from "react-router-dom";

// DRAFT policies for review by a solicitor before launch. Update CONTACT_EMAIL
// to a mailbox that is actually monitored.
const COMPANY = "SPEED-IT DIGITAL TECHNOLOGY LTD";
const ADDRESS = "128 City Road, London EC1V 2NX, United Kingdom";
const COMPANY_NO = "16388603";
const CONTACT_EMAIL = "support@moyosend.com";
const UPDATED = "21 December 2026";

type Section = { title: string; body: string[] };
type Doc = { title: string; intro: string; sections: Section[] };

const DOCS: Record<"terms" | "refunds" | "privacy", Doc> = {
  terms: {
    title: "Terms of Service",
    intro: `These terms govern your use of MoyoSend, operated by ${COMPANY} (company no. ${COMPANY_NO}), ${ADDRESS}. By creating an account or placing an order you agree to them.`,
    sections: [
      {
        title: "What MoyoSend does",
        body: [
          "MoyoSend lets you buy mobile airtime, data bundles and other bill payments for Nigerian phone numbers and accounts. We buy the product from licensed suppliers on your behalf and deliver it to the number or account you give us.",
          "MoyoSend does not hold money for you. We are not a bank, we do not provide wallets or stored balances, and we do not currently offer money transfers.",
        ],
      },
      {
        title: "Your account",
        body: [
          "You must be 18 or over and give accurate information. Keep your password secure and tell us straight away if you think someone else has accessed your account. You are responsible for activity on your account.",
        ],
      },
      {
        title: "Orders and prices",
        body: [
          "The price you see before you pay is the price you are charged. It shows the value of the airtime or data and our service fee separately. If you pay from outside Nigeria, the naira amount is converted at the market rate shown at checkout.",
          "An order is complete when the supplier confirms delivery. Delivery is usually instant but can occasionally take longer.",
        ],
      },
      {
        title: "Check the number before you pay",
        body: [
          "You are responsible for entering the correct phone number or account details. Airtime and data sent to a wrong number cannot be recovered or refunded. See our Refund Policy.",
        ],
      },
      {
        title: "Acceptable use",
        body: [
          "Do not use MoyoSend for fraud, money laundering, to resell in a way that breaches a network's terms, or to attempt to disrupt the service. We may suspend or close accounts, and cancel or hold orders, where we reasonably suspect misuse or are required to by law.",
        ],
      },
      {
        title: "Availability and suppliers",
        body: [
          "We rely on third-party suppliers and payment providers. We do not guarantee uninterrupted service. If a supplier cannot deliver an order, we refund you as set out in the Refund Policy.",
        ],
      },
      {
        title: "Liability",
        body: [
          "Nothing in these terms limits liability that cannot lawfully be limited, including for death or personal injury caused by negligence or for fraud. Subject to that, we are not liable for indirect or consequential loss, and our total liability for any order is limited to the amount you paid for it.",
        ],
      },
      {
        title: "Changes and contact",
        body: [
          `We may update these terms; the current version is always on this page. Questions: ${CONTACT_EMAIL}. These terms are governed by the law of England and Wales.`,
        ],
      },
    ],
  },
  refunds: {
    title: "Refund Policy",
    intro:
      "We want every order to arrive. This page explains when you get your money back and when you cannot.",
    sections: [
      {
        title: "If delivery fails: automatic refund",
        body: [
          "If the network or supplier fails to deliver your airtime or data, we refund the full amount you paid automatically. You do not need to ask. Refunds go back to the original payment method.",
          "Card refunds normally reach your account within 5 to 10 working days, depending on your bank. Naira refunds can take a few working days.",
        ],
      },
      {
        title: "Wrong number: no refund",
        body: [
          "If the order is delivered successfully to the number you entered, it cannot be refunded or reversed, even if the number was wrong. Airtime and data cannot be taken back once delivered. Please check the number carefully before you pay.",
        ],
      },
      {
        title: "Charged but no confirmation",
        body: [
          `If you were charged and the order shows no result after 30 minutes, contact ${CONTACT_EMAIL} with the date, amount and phone number. We will check with the supplier and either complete the order or refund you.`,
        ],
      },
      {
        title: "Your statutory rights",
        body: [
          "Digital products that are delivered immediately cannot be cancelled once delivery starts, and you agree to this when you place the order. This does not affect your legal rights if a product is not as described or is not delivered.",
        ],
      },
    ],
  },
  privacy: {
    title: "Privacy Policy",
    intro: `${COMPANY} ("MoyoSend", "we") is the controller of your personal data. This policy explains what we collect and why, under UK GDPR.`,
    sections: [
      {
        title: "What we collect",
        body: [
          "Account details (email, phone number, country), order details (the phone numbers or accounts you buy for, amounts, dates), device and security information (to protect your account), and payment confirmation data from our payment providers. We do not store full card numbers; card details are handled by our payment providers.",
        ],
      },
      {
        title: "Why we use it",
        body: [
          "To provide and deliver your orders, take payment and issue refunds, prevent fraud, meet legal obligations, provide support, and improve the service. Our legal bases are performing our contract with you, our legal obligations, and our legitimate interests in running a secure service.",
        ],
      },
      {
        title: "Who we share it with",
        body: [
          "Only the providers needed to run the service: payment processors (such as Stripe and Paystack), bill and airtime suppliers (such as VTpass), identity-verification and email providers, and our hosting providers. They act on our instructions or as independent controllers under their own policies. We do not sell your data.",
          "Some providers are outside the UK. Where they are, we rely on approved safeguards for the transfer.",
        ],
      },
      {
        title: "How long we keep it",
        body: [
          "We keep order and payment records for as long as the law requires (usually six years for financial records) and delete or anonymise other data when it is no longer needed.",
        ],
      },
      {
        title: "Your rights",
        body: [
          `You can ask to access, correct, delete or export your data, or object to or restrict how we use it. Email ${CONTACT_EMAIL}. You can also complain to the Information Commissioner's Office (ico.org.uk).`,
        ],
      },
    ],
  },
};

export default function LegalPage({ doc }: { doc: keyof typeof DOCS }) {
  const d = DOCS[doc];
  return (
    <div className="auth-page" style={{ alignItems: "flex-start" }}>
      <div className="auth-card" style={{ maxWidth: 760, margin: "32px auto", textAlign: "left" }}>
        <Link to="/" className="link-button">
          ← Back to MoyoSend
        </Link>
        <h1>{d.title}</h1>
        <p className="muted">Last updated {UPDATED}</p>
        <p>{d.intro}</p>
        {d.sections.map((s) => (
          <section key={s.title}>
            <h3>{s.title}</h3>
            {s.body.map((p, i) => (
              <p key={i}>{p}</p>
            ))}
          </section>
        ))}
        <p className="muted">
          <Link to="/terms">Terms</Link> · <Link to="/refund-policy">Refund Policy</Link> ·{" "}
          <Link to="/privacy">Privacy</Link> · <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>
        </p>
      </div>
    </div>
  );
}
