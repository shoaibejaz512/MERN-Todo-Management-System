export function dataExportReadyTemplate({
  name,
  downloadUrl,
  validityHours = 24,
}) {
  const safeName = String(name || "there").replace(
    /[&<>"']/g,
    (char) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[char]
  );

  const safeUrl = String(downloadUrl || "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;");

  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
</head>

<body style="margin:0; padding:0; background:#f0f2f5;
  font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',
  Roboto,Helvetica,Arial,sans-serif;">

  <table role="presentation" width="100%" cellpadding="0"
    cellspacing="0" style="background:#f0f2f5;padding:40px 20px;">

    <tr>
      <td align="center">

        <table role="presentation" width="100%" cellpadding="0"
          cellspacing="0"
          style="max-width:560px;background:#ffffff;
          border-radius:16px;overflow:hidden;">

          <!-- Header -->
          <tr>
            <td style="background:linear-gradient(135deg,
              #6366f1 0%,#8b5cf6 55%,#a855f7 100%);
              padding:45px 35px;text-align:center;">

              <div style="font-size:42px;margin-bottom:15px;">
                📦
              </div>

              <h1 style="margin:0;color:#ffffff;
                font-size:26px;font-weight:700;">
                Your data export is ready!
              </h1>

              <p style="margin:12px 0 0;color:#ede9fe;
                font-size:15px;">
                Your FlowDo data is ready to download.
              </p>

            </td>
          </tr>

          <!-- Main Content -->
          <tr>
            <td style="padding:40px;">

              <p style="margin:0 0 16px;color:#1f2937;
                font-size:16px;">
                Hey ${safeName},
              </p>

              <p style="margin:0 0 25px;color:#4b5563;
                font-size:15px;line-height:1.7;">
                Great news! We've successfully prepared a copy
                of your FlowDo account data.
                You can now securely access your export.
              </p>

              <!-- Export Details -->
              <table role="presentation" width="100%"
                cellpadding="0" cellspacing="0"
                style="background:#f9fafb;border:1px solid
                #eef0f3;border-radius:12px;padding:20px;">

                <tr>
                  <td style="padding-bottom:14px;">
                    <span style="color:#6b7280;font-size:13px;">
                      Export status
                    </span>
                    <br/>
                    <strong style="color:#059669;font-size:14px;">
                      ✓ Successfully completed
                    </strong>
                  </td>
                </tr>

                <tr>
                  <td style="padding-bottom:14px;">
                    <span style="color:#6b7280;font-size:13px;">
                      File format
                    </span>
                    <br/>
                    <strong style="color:#1f2937;font-size:14px;">
                      JSON
                    </strong>
                  </td>
                </tr>

                <tr>
                  <td>
                    <span style="color:#6b7280;font-size:13px;">
                      Download availability
                    </span>
                    <br/>
                    <strong style="color:#1f2937;font-size:14px;">
                      ${validityHours} hours
                    </strong>
                  </td>
                </tr>

              </table>

              <!-- Download Button -->
              <table role="presentation" width="100%"
                cellpadding="0" cellspacing="0"
                style="margin-top:30px;">

                <tr>
                  <td align="center">

                    <a href="${safeUrl}"
                      style="display:inline-block;
                      background:#6366f1;color:#ffffff;
                      text-decoration:none;padding:15px 32px;
                      border-radius:9px;font-size:15px;
                      font-weight:600;">
                      Download My Data →
                    </a>

                  </td>
                </tr>

              </table>

              <!-- Security Notice -->
              <table role="presentation" width="100%"
                cellpadding="0" cellspacing="0"
                style="margin-top:30px;background:#fff7ed;
                border-left:4px solid #f59e0b;
                border-radius:6px;">

                <tr>
                  <td style="padding:16px;">

                    <strong style="color:#92400e;font-size:14px;">
                      🔒 Security reminder
                    </strong>

                    <p style="margin:8px 0 0;color:#78350f;
                      font-size:13px;line-height:1.6;">
                      Your download will only be available for
                      ${validityHours} hours. After that, the
                      export will expire.
                      Never share your downloaded data with
                      anyone you don't trust.
                    </p>

                  </td>
                </tr>

              </table>

              <p style="margin:25px 0 0;color:#6b7280;
                font-size:13px;line-height:1.7;">
                Didn't request this export? Please log in to
                your FlowDo account and review your account
                security.
              </p>

            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background:#fafafa;padding:25px 35px;
              text-align:center;border-top:1px solid #eef0f3;">

              <p style="margin:0;color:#9ca3af;
                font-size:12px;line-height:1.6;">
                This is an automated security notification
                from FlowDo.
              </p>

              <p style="margin:8px 0 0;color:#9ca3af;
                font-size:12px;">
                © ${new Date().getFullYear()} FlowDo.
                All rights reserved.
              </p>

            </td>
          </tr>

        </table>

      </td>
    </tr>
  </table>

</body>
</html>
`;
}
