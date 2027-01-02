import { createRoot } from "react-dom/client";
import { parseBotRecipe } from "@openteam/contracts/bot-recipe";
import { mobileFixture } from "../../../ios/scripts/fixtures/snapshot";
import { api } from "../../src/renderer/client/openteam-api";
import { SharedTemplateCard } from "../../src/renderer/components/openteam/shared-template-card";
import "../../src/renderer/styles.css";

const cards = [500, 501].map((length) => ({
  ...mobileFixture.channelMessages[0]!,
  id: `template-${length}`,
  metadata: {
    type: "bot-template",
    cardState: "published",
    template: {
      version: 1,
      recipe: {
        profile: { name: "Scout", description: "Find sources." },
        memory: [{ content: "a".repeat(length) }],
        skills: [],
        routines: [],
        plugins: [],
      },
    },
  },
}));

Object.assign(api, {
  async mutateSharedTemplate(id: string, action: string) {
    if (action !== "import") throw new Error("Expected a template import");
    const message = cards.find((card) => card.id === id)!;
    parseBotRecipe(message.metadata.template.recipe);
    return { botId: "imported", message };
  },
});

async function waitFor(selector: string) {
  for (const until = Date.now() + 5_000; Date.now() < until; ) {
    const element = document.querySelector<HTMLElement>(selector);
    if (element) return element;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`Missing ${selector}`);
}

try {
  createRoot(document.getElementById("root")!).render(
    cards.map((message) => (
      <section key={message.id} id={message.id}>
        <SharedTemplateCard message={message} />
      </section>
    ))
  );
  for (const { id } of cards) {
    const card = await waitFor(`#${id}`);
    const button = [...card.querySelectorAll("button")].find(
      (node) => node.textContent === "Use template"
    );
    if (!button) throw new Error("Missing template import button");
    button.click();
  }
  const success = await waitFor('#template-500 [role="status"]');
  const failure = await waitFor('#template-501 [role="alert"]');
  if (
    !success.textContent?.includes("Bot created") ||
    !failure.textContent?.includes("at most 500 characters")
  )
    throw new Error("Template import must show the success or the length error");
  if (document.querySelector('#template-501 [role="status"]'))
    throw new Error("An invalid template reported success");
  console.log(
    "FIXTURE_RESULT " +
      JSON.stringify({
        reports: ["A 500-character memory imports and a longer fact shows the length error"],
      })
  );
} catch (error) {
  console.log("FIXTURE_RESULT " + JSON.stringify({ error: String(error) }));
}
