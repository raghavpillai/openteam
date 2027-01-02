import { expect, test } from "bun:test";
import { loadSettings } from "../settings";

test("finds Free Custom Domain Email by the mailbox domain's MX record", async () => {
  const settings = await loadSettings(
    { EMAIL_ADDRESS: "assistant@example.test", EMAIL_PASSWORD: "test-app-password" },
    {
      mx: async (domain) => {
        expect(domain).toBe("example.test");
        return ["mail.freecustomdomain.email."];
      },
      ispdb: async () => {
        throw new Error("The known MX should be resolved without an ISPDB lookup");
      },
    }
  );

  expect(settings.username).toBe("assistant@example.test");
  expect(settings.imap).toEqual({
    host: "mail.freecustomdomain.email",
    port: 993,
    secure: true,
    starttls: false,
  });
  expect(settings.smtp).toEqual({
    host: "mail.freecustomdomain.email",
    port: 465,
    secure: true,
    starttls: false,
  });
  expect(settings.detectedBy).toBe("Free Custom Domain Email (mail for example.test)");
});

test("does not treat an unrelated MX with a similar hostname as Free Custom Domain Email", async () => {
  const settings = await loadSettings(
    { EMAIL_ADDRESS: "assistant@example.test", EMAIL_PASSWORD: "test-app-password" },
    {
      mx: async () => ["mail.freecustomdomain.email.example.test"],
      ispdb: async () => ({ imap: "imap.example.test:993", smtp: "smtp.example.test:465" }),
    }
  );

  expect(settings.imap.host).toBe("imap.example.test");
  expect(settings.smtp.host).toBe("smtp.example.test");
  expect(settings.detectedBy).toBe("Thunderbird provider database");
});
