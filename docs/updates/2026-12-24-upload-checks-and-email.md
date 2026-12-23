# Upload checks and email

- Word, Excel, PowerPoint and OpenDocument files can be uploaded to projects.
- Images, PDFs, ZIP files and Office documents are rejected when their content doesn't match the extension.
- `EMAIL_PROVIDER=resend` works without installing anything else. Set `RESEND_API_KEY` and `EMAIL_FROM_ADDRESS`, using a domain verified with Resend. A message Resend rejects is now reported as failed.
- The app no longer adds recipient addresses to email logs.
