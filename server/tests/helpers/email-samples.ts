/**
 * One filled-in example per email core sends. The template tests render all of
 * them in every language; scripts/preview-emails.ts writes them to disk.
 */
export interface EmailSample {
  name: string;
  template: string;
  variables: Record<string, unknown>;
}

const base = {
  assetsUrl: "https://api.example.com/v1/email-assets",
  emailTitle: "Subject",
  emailPreview: "Subject",
  supportEmail: "support@hay.chat",
  companyName: "Hay.chat",
  currentYear: "2026",
  recipientEmail: "maya@oakline.example",
  userName: "Maya Torres",
  userEmail: "maya@oakline.example",
};
const link = "https://eu.hay.chat/verify?token=8f2c41d0a7";
const button = (text: string) => ({ actionButton: { url: "https://eu.hay.chat/x", text } });
const request = {
  requestedAt: "16 December 2026 at 14:02 UTC",
  changedAt: "16 December 2026 at 14:06 UTC",
  requestOrigin: "Chrome, macOS, 81.2.69.160",
};
const addresses = { oldEmail: "maya@oakline.example", newEmail: "maya.torres@oakline.example" };
const invitation = {
  inviterName: "Ana Duarte",
  inviterEmail: "ana@oakline.example",
  inviterInitials: "AD",
  organizationName: "Oakline",
  expiresAt: "23 December 2026",
  acceptInvitationUrl: link,
  declineInvitationUrl: link,
};

const sample = (
  name: string,
  template: string,
  variables: Record<string, unknown>,
): EmailSample => ({ name, template, variables: { ...base, ...variables } });

export const EMAIL_SAMPLES: EmailSample[] = [
  sample("confirm signup", "verify-signup-email", { verificationUrl: link }),
  sample("reset password", "reset-password", { resetLink: link, ...request }),
  sample("password changed", "password-changed", request),
  sample("confirm new email", "verify-email-change", { verificationUrl: link, ...addresses }),
  sample("email change asked", "email-change-pending", {
    cancelUrl: link,
    ...addresses,
    ...request,
  }),
  sample("email changed", "email-changed", { ...addresses, ...request }),
  sample("invitation", "organization-invitation", {
    ...invitation,
    isAdmin: true,
    isNewUser: true,
    message: "Could you look after the returns playbook while I am away?",
  }),
  sample("invitation without a note", "organization-invitation", { ...invitation, isAgent: true }),
  sample("customer waiting", "conversation-waiting", {
    title: "Daniel Reyes is still waiting",
    message: "Daniel Reyes asked for a person and nobody on your team has answered yet.",
    customerName: "Daniel Reyes",
    initials: "DR",
    status: "Asked for a person",
    waited: "20 min",
    messages: [
      { fromCustomer: true, text: "My oak side table arrived with a split leg." },
      {
        fromCustomer: false,
        sender: "AI agent",
        text: "I’m sorry about that. I can refund the €189 today. Would that work for you?",
      },
      { fromCustomer: true, text: "I’d rather have a new one, and I need it before Friday." },
      { fromCustomer: true, text: "Can I talk to a person?" },
    ],
    footerNote: "You get this email because you are set to Available in Hay.chat.",
    ...button("Open the conversation"),
  }),
  sample("customer waiting, details hidden", "conversation-waiting", {
    title: "Daniel Reyes is still waiting",
    message: "Daniel Reyes asked for a person and nobody on your team has answered yet.",
    customerName: "Daniel Reyes",
    initials: "DR",
    status: "Asked for a person",
    waited: "20 min",
    messages: [],
    footerNote: "You get this email because you are set to Available in Hay.chat.",
    ...button("Open the conversation"),
  }),
  sample("team question", "notification", {
    notificationTitle: "Can you answer this one?",
    notificationMessage:
      "Priya Shah asked something the AI couldn't answer, so it is checking with your team.",
    quotes: [
      { label: "Customer's message", value: "Hi! I spill a lot. How hot can I wash the covers?" },
      { label: "The AI is asking", value: "Can the linen covers be washed at 60 degrees?" },
    ],
    additionalInfo: "The link needs no login, works once and expires in 24 hours.",
    ...button("Answer the question"),
  }),
  sample("channel down", "notification", {
    notificationTitle: "WhatsApp is disconnected",
    notificationMessage:
      "The connection was revoked or expired. Hay.chat cannot receive or send messages on this channel until you reconnect it.",
    footerNote: "Sent to every owner and admin of this organization.",
    ...button("Reconnect WhatsApp"),
  }),
  sample("chargeback opened", "notification", {
    notificationTitle: "A customer opened a chargeback",
    notificationMessage: "Shopify reported it on order #10482.",
    details: [
      { label: "Order", value: "#10482" },
      { label: "Amount", value: "189.00 EUR" },
      { label: "Evidence due by", value: "28 December 2026 at 23:59 UTC" },
    ],
    additionalInfo: "Review the response on Shopify before the due date.",
    ...button("Open the dispute"),
  }),
  sample("chargeback due", "notification", {
    notificationTitle: "Chargeback evidence is due soon",
    notificationMessage: "The evidence for order #10482 is due and nothing has been attached yet.",
    stops: [
      { state: "done", when: "16 Dec", what: "Chargeback opened" },
      { state: "now", when: "26 Dec", what: "Today. No evidence attached" },
      { state: "next", when: "28 Dec", what: "Last day to send evidence" },
    ],
    ...button("Open the dispute"),
  }),
  sample("product case", "notification", {
    notificationTitle: "A product problem case is complete",
    notificationMessage: "Hay.chat collected the evidence for a product problem.",
    quotes: [{ label: "Summary", value: "The lotion smells sour and has separated." }],
    details: [
      { label: "Product", value: "Body lotion" },
      { label: "Lot / batch", value: "L2309B" },
    ],
    relatedItems: [
      { text: "Photo 1", url: "https://eu.hay.chat/v1/media/1" },
      { text: "Invoice", url: "https://eu.hay.chat/v1/media/2" },
    ],
    ...button("Open the conversation"),
  }),
  sample("weekly insights", "insight-digest", {
    title: "What your customers kept asking",
    message: "Hay.chat found 4 new patterns in your conversations this week.",
    patterns: [
      {
        text: "Delivery dates missing on made-to-order items",
        size: "38 conversations",
        url: link,
      },
      { text: "Return label link expires too soon", size: "21 conversations", url: link },
    ],
    stats: [
      { label: "New", value: "4" },
      { label: "Came back after addressed", value: "1" },
      { label: "Working well", value: "6" },
      { label: "Fixed after addressed", value: "5 of 7" },
    ],
    footerNote: "You get this weekly digest as an owner or admin.",
    ...button("Open Insights"),
  }),
  sample("shopper reply", "shopper-reply", {
    brandName: "Oakline",
    title: "You have a reply",
    sender: "Ana",
    initials: "A",
    reply: "Hi Daniel, the new leg ships tomorrow and should reach you on Thursday.",
    note: "Replies to this email don't reach the team. Open the chat to keep talking.",
    footerNote: "You left this address in our chat.",
    ...button("Continue the conversation"),
  }),
  sample("confirm data export", "privacy-export-request", {
    verificationUrl: link,
    expiresInHours: 24,
  }),
  sample("data export ready", "privacy-export-ready", { downloadUrl: link, expiresInDays: 7 }),
  sample("customer export for the store", "privacy-export-ready-merchant", {
    downloadUrl: link,
    expiresInDays: 7,
    customerLabel: "Daniel Reyes · daniel@example.com",
    requestReference: "SHOP-77120",
  }),
  sample("confirm deletion", "privacy-deletion-request", {
    verificationUrl: link,
    expiresInHours: 24,
  }),
  sample("data deleted", "privacy-deletion-complete", {}),
];
