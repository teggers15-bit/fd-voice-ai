// Text messages: links to callers during a call, and message/tour notices to the team.
// Texting US numbers from a 10DLC number needs an approved A2P campaign; until then
// SMS_ENABLED stays false and the assistant tells callers the website instead.
import twilio from 'twilio';
import { config, knowledge } from './config.js';

let client;
function tw() {
  if (!config.twilioAccountSid || !config.twilioAuthToken) return null;
  client ??= twilio(config.twilioAccountSid, config.twilioAuthToken);
  return client;
}

export function smsReady() {
  return config.smsEnabled && !!tw() && !!(config.messagingServiceSid || config.notifySmsFrom);
}

export async function sendSms(to, body) {
  if (!smsReady()) throw new Error('texting is not turned on');
  const params = { to, body };
  if (config.messagingServiceSid) params.messagingServiceSid = config.messagingServiceSid;
  else params.from = config.notifySmsFrom;
  const msg = await tw().messages.create(params);
  return msg.sid;
}

// The only texts the assistant may send a caller. Fixed wording, links from FD's own site.
export function linkText(kind, clubId) {
  const club = knowledge.clubs[clubId];
  const clubPage = club ? `https://fdgyms.com/${clubId}` : 'https://fdgyms.com/locations';
  const where = club ? `Fitness Depot ${club.name}` : 'Fitness Depot';
  const texts = {
    join: `${where}: join online here ${clubPage} . Questions? Call (601) 345-3344. Reply STOP to opt out.`,
    tour: `${where}: book a tour here https://fdgyms.com/book-tour . Or stop by during staffed hours. Reply STOP to opt out.`,
    club_info: `${where}: hours, amenities and memberships ${clubPage} . Reply STOP to opt out.`,
    pay: `Fitness Depot: pay a past-due balance or update your card here https://app.fdgyms.com (open it on your phone). Log in to the Fitness Depot Gym app with your phone number or email, then pay the open invoice, or update your card under Profile, Payment Methods. Reply STOP to opt out.`,
    minor_waiver: `Fitness Depot minor waiver: https://fdgyms.com/minor-waiver . Reply STOP to opt out.`,
  };
  return texts[kind];
}
