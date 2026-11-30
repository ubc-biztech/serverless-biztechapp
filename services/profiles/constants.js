export const TYPES = Object.freeze({
  CONNECTION: "CONNECTION",
  PROFILE: "PROFILE"
});

export const PROFILE_TYPES = Object.freeze({
  ATTENDEE: "ATTENDEE",
  PARTNER: "PARTNER",
  EXEC: "EXEC"
});

export const MUTABLE_PROFILE_ATTRIBUTES = Object.freeze({
  fname: "fname",
  lname: "lname",
  pronouns: "pronouns",
  major: "major",
  year: "year",
  company: "company",
  position: "position",
  hobby1: "hobby1",
  hobby2: "hobby2",
  funQuestion1: "funQuestion1",
  funQuestion2: "funQuestion2",
  linkedIn: "linkedIn",
  profilePictureURL: "profilePictureURL",
  additionalLink: "additionalLink",
  resumeURL: "resumeURL",
  description: "description"
});

export const PROFILE_USER_ATTRIBUTES = Object.freeze({
  fname: "fname",
  lname: "lname",
  pronouns: "gender",
  major: "major",
  year: "year"
});

export const PRIVATE_PROFILE_ATTRIBUTES = Object.freeze({
  phoneNumber: "phoneNumber",
  allowSmsNotifications: "allowSmsNotifications",
  smsConsentUpdatedAt: "smsConsentUpdatedAt",
  smsConsentSource: "smsConsentSource",
  resume: "resume"
});
