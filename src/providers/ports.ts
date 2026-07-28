import { HttpResponse } from "./httpresponse";
import { lookupPostcode } from "./idealpostcodes";
import { sendEmail } from "./sendgrid";

export type Coordinates = { longitude: number; latitude: number };

export type EmailMessage = { to: string; from: string; subject: string; body: string };

// The supplied mocks fail randomly, which is realistic but untestable. Ports
// let tests inject deterministic providers; the mock files stay untouched.
export type Geocoder = (postcode: string) => Promise<HttpResponse<Coordinates>>;
export type Emailer = (message: EmailMessage) => Promise<HttpResponse<void>>;

export const realGeocoder: Geocoder = (postcode) => lookupPostcode(postcode);
export const realEmailer: Emailer = (message) => sendEmail(message);
