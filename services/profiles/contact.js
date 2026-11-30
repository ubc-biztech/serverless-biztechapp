const E164 = /^\+[1-9]\d{7,14}$/;

export function normalizeProfileContact(input, existingProfile = {}) {
  const contact = {};
  const previousPhone = existingProfile.phoneNumber ?? null;

  if (input.phoneNumber !== undefined) {
    const phone = typeof input.phoneNumber === "string"
      ? input.phoneNumber.trim() || null
      : input.phoneNumber;
    if (phone !== null && (typeof phone !== "string" || !E164.test(phone))) {
      throw new TypeError("Enter a phone number with its country code.");
    }
    contact.phoneNumber = phone;
    if (phone !== previousPhone) contact.allowSmsNotifications = false;
  }

  if (input.allowSmsNotifications !== undefined) {
    if (typeof input.allowSmsNotifications !== "boolean") {
      throw new TypeError("SMS preference must be true or false.");
    }
    const phone = contact.phoneNumber === undefined ? previousPhone : contact.phoneNumber;
    if (input.allowSmsNotifications && !E164.test(phone ?? "")) {
      throw new TypeError("Add a valid phone number to allow SMS notifications.");
    }
    contact.allowSmsNotifications = input.allowSmsNotifications;
  }

  return contact;
}

export function guardProfilePhone(update, existingProfile) {
  update.ExpressionAttributeNames["#previousPhoneNumber"] = "phoneNumber";
  if (existingProfile.phoneNumber === undefined) {
    update.ConditionExpression += " AND attribute_not_exists(#previousPhoneNumber)";
  } else {
    update.ConditionExpression += " AND #previousPhoneNumber = :previousPhoneNumber";
    update.ExpressionAttributeValues[":previousPhoneNumber"] = existingProfile.phoneNumber;
  }
}
