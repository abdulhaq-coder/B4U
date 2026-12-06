import { LegalDocumentType } from '@prisma/client';

export interface LegalDocumentSeedItem {
  type: LegalDocumentType;
  slug: string;
  title: string;
  version: string;
  effectiveDate: Date;
  content: string;
}

const DEFAULT_EFFECTIVE_DATE = new Date('2026-01-01T00:00:00.000Z');

const PRIVACY_POLICY_CONTENT = `# Beauty4U Privacy Policy

**Effective Date:** January 1, 2026  
**Version:** 1.0.0

Beauty4U ("Beauty4U", "we", "our", or "us") operates a global multi-role salon, beauty, and parlour appointment booking platform connecting customers with independent salon owners, branches, and stylists. This Privacy Policy explains how we collect, use, store, share, and protect your personal information when you use the Beauty4U mobile applications, web applications, and APIs (collectively, the "Platform").

---

## 1. Information We Collect

### 1.1 Account & Profile Information
When you register or update your Beauty4U account, we collect:
- Full name, email address, and encrypted password credentials (or social sign-in identifiers from Google or Apple).
- Optional or role-required profile details, including phone number, date of birth, gender, country, city, and profile avatar.
- Account security settings, including two-factor authentication (2FA) status and session metadata (IP address and user-agent string).

### 1.2 Salon Owner, Business & Staff Information
When you register as a Salon Owner and manage a salon brand on Beauty4U, we collect:
- Brand and branch details, including salon name, biography, business phone numbers, street address, city, geolocation coordinates, operating hours, currency, and timezone.
- Uploaded media assets such as brand logos, branch photography, service and deal imagery, staff portraits, and community portfolio posts.
- Staff records created by salon owners, including staff member names, job titles, contact phone numbers, assigned services, work logs, time-off schedules, and compensation/commission structures.
- Client management records maintained by salons (such as client notes, service formulas, allergy notes, visit history, and no-show counts) strictly to deliver safe and personalized salon services.

### 1.3 Booking & Payment Records
When you schedule, modify, or complete an appointment, we record:
- Selected branch, stylist/staff member, services or deals, appointment date and time, booking status, promo codes applied, and booking notes.
- Payment method selected (e.g., cash, card, online, or bank transfer), payment status, transaction totals, discounts, and timestamps. We do not store raw payment card numbers on Beauty4U servers.
- Cancellation, rescheduling, and no-show history associated with bookings.

### 1.4 Push Notifications & Communication Preferences
- If you enable push notifications on iOS, Android, or web, we store your device push tokens (e.g., Firebase Cloud Messaging tokens) and platform type to deliver booking updates, reminders, and platform alerts.
- You may toggle **Push Notifications** and **Promotional Emails** at any time from your account Settings. Turning off push notifications stops remote device push alerts while preserving your in-app notification inbox.

### 1.5 Reviews, Community Posts & Diagnostics
- Reviews, star ratings, owner replies, likes, saves, and moderation reports you submit on the Platform.
- Technical logs and rate-limiting telemetry necessary to maintain Platform uptime, prevent abuse, and diagnose service errors.

---

## 2. How We Use Your Information

We process your information strictly to:
1. Create, authenticate, and secure your customer, salon owner, or administrator account.
2. Facilitate appointment discovery, real-time availability checks, booking confirmation, reminders, rescheduling, and cancellation workflows.
3. Enable salon owners to manage branches, services, deals, staff schedules, client records, expenses, and analytics.
4. Send transactional notifications (such as email verification codes, password resets, and booking confirmations) and, only when opted in, promotional emails or push alerts.
5. Moderate community content, prevent fraud, enforce our Terms of Service, and comply with applicable legal obligations.

---

## 3. How We Share Information

We do **not** sell your personal data. We share data only in the following limited circumstances:
- **Between Customers & Salons:** When you book an appointment, your name, contact details, and booking notes are shared with the selected salon branch and assigned stylist so they can fulfill your appointment.
- **Public Salon Listings & Reviews:** Approved salon branch profiles, service catalogs, portfolio posts, and published customer reviews are visible to Platform users.
- **Infrastructure & Service Providers:** We rely on trusted cloud hosting, encrypted database, object storage, transactional email, and push notification providers bound by strict confidentiality and data-processing obligations.
- **Legal Compliance & Safety:** We may disclose information when required by law, valid legal process, or to protect the rights, safety, and integrity of Beauty4U and its users.

---

## 4. Data Retention & Security

- We apply industry-standard safeguards including Argon2id password hashing, TLS encryption in transit, scoped access controls, and session revocation.
- We retain account, booking, and business records only as long as your account remains active or as required to meet legitimate business, accounting, dispute-resolution, and legal requirements.

---

## 5. Your Rights & Permanent Account Deletion

Depending on your jurisdiction, you have the right to access, correct, export, or delete your personal data and to withdraw marketing consent at any time.

### Deleting Your Account
- You can permanently delete your Beauty4U account directly inside the app via **Settings → Delete Account** (or via our account deletion endpoint).
- Upon deletion, your personal account details, active sessions, linked social logins, device push tokens, notifications, and uploaded media assets are permanently removed, and public engagement counts and branch review averages are recalculated.
- To protect customers with confirmed appointments, Salon Owners must complete or cancel all active upcoming bookings before deleting their owner account.

---

## 6. Children's Privacy

Beauty4U is not intended for children under the age of 13 (or the minimum digital consent age in your country). We do not knowingly collect personal information from children below that threshold.

---

## 7. Changes to This Privacy Policy

We may update this Privacy Policy periodically to reflect platform improvements or legal changes. Whenever we publish an updated version, we will update the version number and effective date at the top of this page.

---

## 8. Contact Us

If you have questions, privacy requests, or data-protection concerns, please contact our support team at:

- **Email:** [support@beautie4u.com](mailto:support@beautie4u.com)
- **Platform:** Beauty4U Privacy & Support Team
`;

const TERMS_OF_SERVICE_CONTENT = `# Beauty4U Terms of Service

**Effective Date:** January 1, 2026  
**Version:** 1.0.0

Welcome to Beauty4U. These Terms of Service ("Terms") govern your access to and use of the Beauty4U mobile applications, websites, and related booking services (collectively, the "Platform"). By creating an account, booking an appointment, or listing a salon on Beauty4U, you agree to be bound by these Terms.

---

## 1. Platform Role & Eligibility

1. **Marketplace Role:** Beauty4U provides an online marketplace and salon management platform that enables customers to discover and book appointments with independent salon owners and beauty professionals ("Salons"). Each Salon is an independent business solely responsible for the quality, safety, licensing, pricing, and delivery of its services.
2. **Eligibility:** You must be at least 13 years old (and at least 18 years old to register and operate a Salon Owner account) and legally capable of entering into a binding agreement.
3. **Accurate Information:** You agree to provide truthful, accurate, and up-to-date registration, contact, and business information and to safeguard your account password and two-factor authentication credentials.

---

## 2. Accounts & User Roles

- **Customers:** May browse approved salons, book appointments, apply valid promotional codes, manage notification preferences, submit honest reviews, and interact with salon portfolio posts.
- **Salon Owners:** May onboard and manage one or more salon branches, publish services and promotional deals, manage staff rosters and schedules, log walk-in or app appointments, maintain client notes, and respond to customer reviews. All newly submitted branches are subject to Beauty4U review and verification unless granted trusted brand status.
- **Account Security:** You are responsible for all activity occurring under your account. Notify us immediately at [support@beautie4u.com](mailto:support@beautie4u.com) if you suspect unauthorized access.

---

## 3. Bookings, Payments & Pricing

1. **Appointment Requests & Confirmations:** Bookings placed through the Platform are subject to stylist availability, branch operating hours, holidays, and salon confirmation workflows.
2. **Pricing & Currencies:** Service and deal prices are set by each Salon in its configured branch currency. Applicable discounts and promo codes are calculated at booking time according to each Salon's active promo terms.
3. **Payments:** Payments may be settled in-salon (e.g., cash, card, bank transfer) or through supported online methods as indicated at booking. Salons are solely responsible for issuing receipts, honoring quoted prices, and fulfilling applicable tax obligations.

---

## 4. Cancellations, Rescheduling & No-Show Policy

1. **Customer Cancellations & Rescheduling:** Customers should cancel or reschedule appointments as early as possible through the Platform so stylists can release reserved time slots. Excessive late cancellations or repeated no-shows may result in a Salon restricting or blocking future bookings at that brand.
2. **No-Shows:** If a customer fails to arrive within the Salon's grace window without prior notice, the Salon may mark the appointment as a **No-Show**.
3. **Salon Cancellations:** Salons must honor confirmed appointments in good faith and promptly notify affected customers if an emergency requires rescheduling or cancellation. Repeated unjustified cancellations may lead to branch suspension or removal from the Platform.

---

## 5. Reviews, Portfolio Posts & Acceptable Use

You agree not to:
- Post false, defamatory, hateful, sexually explicit, infringing, or misleading content, reviews, or salon listings.
- Manipulate ratings, impersonate another person or business, scrape Platform data, bypass rate limits, or interfere with Platform security.
- Upload media that you do not own or have legal permission to publish.

Beauty4U reserves the right to hide, remove, or moderate any post, review, or branch listing that violates these Terms or applicable law.

---

## 6. Intellectual Property

All Beauty4U software, branding, trademarks, designs, and documentation belong to Beauty4U or its licensors. By uploading salon imagery, logos, or portfolio posts to the Platform, you grant Beauty4U a non-exclusive, worldwide, royalty-free license to host, display, resize, and distribute that content solely to operate and promote the Platform.

---

## 7. Account Suspension & Termination

- **By You:** You may permanently delete your account at any time through **Settings → Delete Account**. Salon Owners must complete or cancel all active upcoming bookings before closing their account.
- **By Beauty4U:** We may suspend or terminate accounts or branches that breach these Terms, engage in fraudulent or abusive behavior, fail verification standards, or create safety risks for customers or partners.

---

## 8. Disclaimers & Limitation of Liability

The Platform is provided on an **"as is"** and **"as available"** basis. To the fullest extent permitted by applicable law, Beauty4U disclaims all implied warranties and is not liable for indirect, incidental, consequential, or punitive damages, or for any injury, dissatisfaction, or dispute arising directly from salon treatments performed by independent Salons.

---

## 9. Updates to These Terms

We may revise these Terms from time to time. Material updates will be published with a new version number and effective date. Continued use of the Platform after updated Terms take effect constitutes your acceptance of the revised Terms.

---

## 10. Contact & Support

For questions regarding these Terms, salon onboarding, or dispute assistance, please reach out to us at:

- **Email:** [support@beautie4u.com](mailto:support@beautie4u.com)
- **Platform:** Beauty4U Legal & Support Team
`;

export const LEGAL_DOCUMENTS_SEED: LegalDocumentSeedItem[] = [
  {
    type: LegalDocumentType.PRIVACY_POLICY,
    slug: 'privacy-policy',
    title: 'Privacy Policy',
    version: '1.0.0',
    effectiveDate: DEFAULT_EFFECTIVE_DATE,
    content: PRIVACY_POLICY_CONTENT.trim(),
  },
  {
    type: LegalDocumentType.TERMS_OF_SERVICE,
    slug: 'terms-of-service',
    title: 'Terms of Service',
    version: '1.0.0',
    effectiveDate: DEFAULT_EFFECTIVE_DATE,
    content: TERMS_OF_SERVICE_CONTENT.trim(),
  },
];
