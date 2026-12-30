// npm run email -- you@example.com   sends one test email with the settings in .env
import { mailSettings } from '../src/mail.js';

const to = process.argv[2], stop = (m) => { console.error(`\n${m}\n`); process.exit(1); };
if (!/^[^\s@]+@[^\s@]+$/.test(to ?? '')) stop('Say where to send the test, for example: npm run email -- you@example.com');
try {
  const mail = mailSettings(process.env);
  if (!mail) stop('Email alerts are off. Add SMTP_URL, MAIL_FROM and SITE_URL to .env first. See "Email alerts" in the README.');
  await mail.send(to, 'Fixlog test email', `Email alerts are working.\n\nLinks in them will open ${mail.site}\n`);
  console.log(`Sent to ${to}. If it doesn't arrive, look in spam. Restart Fixlog to turn alerts on.`);
} catch (e) { stop(`The test email was not sent: ${e.message}`); }
