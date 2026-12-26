// Who can take part at a client brand (pilot batch 2, Dec 26): the countries that are open, their states, the minimum
// age, and working out an age from a birth date. No database or web code, so a lawyer can read the lists and tests are easy.
//
// Owner's decisions (Dec 24): 13 and over, open in the United States and India, every state. A super admin can exclude a
// state or a country later (db.excludedPlaces, set in /super).
// zone: whose calendar an age is worked out on, the country's earliest one: a too-young answer is final, so nobody may be
// refused on their birthday because it is still the day before somewhere else.
// To open another country, add it here with its minimum age. The terms say 16 in the EU and the UK. A player who moves
// to a country with a higher minimum age must then be asked for their birth date again: today both are 13, so
// POST /api/me/eligibility doesn't do that yet.

const list = (country, text) => text.trim().split(/\s*\n\s*/).map((line) => ({ code: `${country}-${line.slice(0, 2)}`, name: line.slice(3) }));

export const COUNTRIES = {
  // 50 states, Washington DC and the 5 inhabited territories.
  US: { name: "United States", minAge: 13, zone: "America/New_York", regions: list("US", `
    AL Alabama
    AK Alaska
    AS American Samoa
    AZ Arizona
    AR Arkansas
    CA California
    CO Colorado
    CT Connecticut
    DE Delaware
    DC District of Columbia
    FL Florida
    GA Georgia
    GU Guam
    HI Hawaii
    ID Idaho
    IL Illinois
    IN Indiana
    IA Iowa
    KS Kansas
    KY Kentucky
    LA Louisiana
    ME Maine
    MD Maryland
    MA Massachusetts
    MI Michigan
    MN Minnesota
    MS Mississippi
    MO Missouri
    MT Montana
    NE Nebraska
    NV Nevada
    NH New Hampshire
    NJ New Jersey
    NM New Mexico
    NY New York
    NC North Carolina
    ND North Dakota
    MP Northern Mariana Islands
    OH Ohio
    OK Oklahoma
    OR Oregon
    PA Pennsylvania
    PR Puerto Rico
    RI Rhode Island
    SC South Carolina
    SD South Dakota
    TN Tennessee
    TX Texas
    VI U.S. Virgin Islands
    UT Utah
    VT Vermont
    VA Virginia
    WA Washington
    WV West Virginia
    WI Wisconsin
    WY Wyoming`) },
  // 28 states and 8 union territories.
  IN: { name: "India", minAge: 13, zone: "Asia/Kolkata", regions: list("IN", `
    AN Andaman and Nicobar Islands
    AP Andhra Pradesh
    AR Arunachal Pradesh
    AS Assam
    BR Bihar
    CH Chandigarh
    CG Chhattisgarh
    DH Dadra and Nagar Haveli and Daman and Diu
    DL Delhi
    GA Goa
    GJ Gujarat
    HR Haryana
    HP Himachal Pradesh
    JK Jammu and Kashmir
    JH Jharkhand
    KA Karnataka
    KL Kerala
    LA Ladakh
    LD Lakshadweep
    MP Madhya Pradesh
    MH Maharashtra
    MN Manipur
    ML Meghalaya
    MZ Mizoram
    NL Nagaland
    OD Odisha
    PY Puducherry
    PB Punjab
    RJ Rajasthan
    SK Sikkim
    TN Tamil Nadu
    TS Telangana
    TR Tripura
    UP Uttar Pradesh
    UK Uttarakhand
    WB West Bengal`) },
};
export const OTHER = "other"; // "Another country": can look, can't play; no age rule of its own (13 is used)
export const DEFAULT_MIN_AGE = 13;

const country = (code) => (Object.hasOwn(COUNTRIES, String(code)) ? COUNTRIES[code] : null);
const region = (countryCode, code) => country(countryCode)?.regions.find((r) => r.code === code) || null;

// What the shopper picked, checked: { country, region } or null when it isn't on the list. "other" has no region.
export function readPlace(countryCode, regionCode) {
  if (countryCode === OTHER) return { country: OTHER, region: null };
  return region(countryCode, regionCode) ? { country: countryCode, region: regionCode } : null;
}
export function placeName(p) {
  if (!p) return "";
  if (p.country === OTHER) return "Another country";
  return [region(p.country, p.region)?.name, country(p.country)?.name].filter(Boolean).join(", ");
}
export const placeZone = (countryCode) => country(countryCode)?.zone ?? "Pacific/Auckland";
export const minAge = (countryCode) => country(countryCode)?.minAge ?? DEFAULT_MIN_AGE;
// Open: a country on the list, and neither it nor the state is excluded (codes like "US-NJ", or "IN" for all of India).
export const isOpen = (p, excluded = []) => Boolean(country(p?.country)) && !excluded.includes(p.country) && !excluded.includes(p.region);
// A code a super admin may exclude: a country or one of its states. Returns its name, or null.
export function excludableName(code) {
  if (country(code)) return `All of ${country(code).name}`;
  const c = String(code).split("-")[0];
  return region(c, code) ? placeName({ country: c, region: code }) : null;
}

// Age in whole years on `today` (both "YYYY-MM-DD"), or null when the birth date isn't a real day, is in the future or is
// more than 120 years ago. Someone born on 29 February turns a year older on 1 March in years without a 29 February.
export function ageOn(birth, today) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(birth));
  if (!m) return null;
  const d = new Date(`${birth}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== birth || birth > today) return null; // e.g. 31 April
  const age = Number(today.slice(0, 4)) - Number(m[1]) - (today.slice(5) < birth.slice(5) ? 1 : 0);
  return age > 120 ? null : age;
}
