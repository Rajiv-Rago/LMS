import { z } from "zod";

export const httpUrl = z
  .string()
  .url("Must be a valid URL")
  .refine((url) => /^https?:\/\//i.test(url), {
    message: "URL must use http or https",
  });

/** An optional link field: an empty string means "no link" and is read as null. */
export const optionalLinkUrl = z
  .preprocess((value) => (value === "" ? null : value), httpUrl.nullable())
  .optional();
