import { predict } from "./hypothesis";

export const path = "/bot/workstream/copper-field";
export const facts = {
  A: "Lime jet.",
  B: "Jet jet jet jet lime.",
  C: "Lime pond rust seven.",
  D: "Jet pond rust.",
  E: "Ivy.",
  F: "Pond salt gold blue lime dust frost.",
};
export const queries = [
  "jet",
  "lime",
  "jet lime",
  "copper",
  "field jet",
  "pond",
  "rust",
  "lime pond",
  "ivy jet lime",
  "pond rust salt",
  "blue seven",
  "dust gold rust",
  "jet pond rust",
  "ivy lime",
  "ivy field",
  "rust seven jet",
  "je",
  "jetty",
  "pond pond lime",
  "rust lime jet ivy",
  "jet seven",
  "lime salt",
  "pond gold seven",
  "seven rust ivy",
  "lime jet blue frost",
  "pond ivy jet",
  "field lime rust",
];
if (import.meta.main) {
  for (const query of queries) console.log(query, predict(query, path, facts));
}

// Collected after the query predictions were frozen. Never derive these from predict().
export const observed = [
  "BAD",
  "BACF",
  "BADCF",
  "EBADCF",
  "BADECF",
  "DCF",
  "DC",
  "CFDBA",
  "EBADCF",
  "FDC",
  "CF",
  "FDC",
  "DCBAF",
  "EBACF",
  "EBADCF",
  "CDBA",
  "DBA",
  "",
  "CFDBA",
  "EDCBAF",
  "CBAD",
  "FBAC",
  "CFD",
  "CED",
  "FBADC",
  "EDBACF",
  "CDBAFE",
];
