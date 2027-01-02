import * as holdout from "./holdout";
import { language } from "./language";
import * as zircon from "./zircon";

export type FileCase = {
  path: string;
  facts: Record<string, string>;
  searches: [string, string][];
  // Page boundaries are encoded as an array of strings in display order.
  pages: [mode: "list" | "open" | "search", limit: number, expected: string[], query?: string][];
};

const orchid = { A: "Juno coral.", B: "Iris cold.", C: "Mint cold.", D: "Mint iris." };
const orchidQueries: FileCase["searches"] = [
  ["Juno mint iris", "DACB"],
  ["Juno mint cold", "CADB"],
  ["Juno cold iris", "BADC"],
  ["Juno mint", "ADC"],
  ["Juno mint iris cold", "DCBA"],
  ["Juno coral mint iris cold", "ADCB"],
];

export const cases: FileCase[] = [
  {
    ...zircon,
    pages: [
      ["open", 2, ["CD", "AB"]],
      ["open", 3, ["BCD", "A"]],
      ["list", 2, ["DC", "BA"]],
      ["search", 1, ["A", "C", "B"], "amber cobalt"],
    ],
  },
  {
    path: "/bot/workstream/kite-matrix",
    facts: { A: "Fenn lupin.", B: "Fenn peach.", C: "Sage lupin.", D: "Reed flax." },
    searches: [
      ["fenn lupin reed", "ADCB"],
      ["fenn lupin peach", "BAC"],
      ["fenn lupin sage", "CAB"],
      ["fenn lupin reed flax", "DACB"],
      ["reed fenn", "DBA"],
      ["reed lupin", "DCA"],
      ["peach lupin", "BCA"],
      ["fenn sage peach", "BCA"],
      ["fenn lupin", "ACB"],
      ["fenn fenn reed", "DBA"],
      ["reed peach", "DB"],
      ["reed matrix", "DCBA"],
      ["Kite", "DCBA"],
      ["it fenn", "BA"],
      ["reed fenn lupin", "ADCB"],
      ["fenn lupin flax", "ADCB"],
      ["FENN LUPIN REED", "ADCB"],
      ["reed fenn sage", "DCBA"],
      ["fenn sage", "CBA"],
      ["flax peach", "DB"],
      ["reed lupin peach", "DBCA"],
      ["fenn lupin nonexistentwordxy", "ACB"],
      ["reed", "D"],
      ["fenn reed matrix", "DBAC"],
    ],
    pages: [
      ["list", 2, ["DC", "BA"]],
      ["open", 2, ["CD", "AB"]],
    ],
  },
  {
    path: "/bot/workstream/orchid-bench",
    facts: orchid,
    searches: orchidQueries,
    pages: [],
  },
  {
    path: "/bot/workstream/orchid-bench",
    facts: { ...orchid, E: "Drift stone." },
    searches: orchidQueries,
    pages: [["open", 2, ["DE", "BC", "A"]]],
  },
  {
    path: "/bot/workstream/tide-panel",
    facts: {
      A: "Umber.",
      B: "Umber dune.",
      C: "Umber dune pearl wave.",
      D: "Umber dune pearl wave drift shell gull harbor dusk.",
    },
    searches: [
      ["umber", "ABCD"],
      ["dune", "BCD"],
      ["pearl", "CD"],
      ["wave", "CD"],
      ["tide", "ABCD"],
      ["panel", "ABCD"],
      ["umber dune", "BCDA"],
      ["umber pearl", "CDAB"],
      ["umber dune pearl", "CDBA"],
      ["dune pearl", "CDB"],
      ["dune wave", "CDB"],
      ["umber drift", "DABC"],
      ["umber gull pearl", "DCAB"],
      ["drift pearl", "DC"],
      ["tide pearl", "CDAB"],
      ["panel umber", "ABCD"],
      ["umbe", "DCBA"],
      ["umber pearl wave", "CDAB"],
      ["umber dune pearl wave", "CDBA"],
      ["harbor", "D"],
    ],
    pages: [],
  },
  {
    path: holdout.path,
    facts: holdout.facts,
    searches: holdout.queries.map((q, i) => {
      const value = holdout.observed[i];
      if (value === undefined) throw new Error("Missing holdout result");
      return [q, value];
    }),
    pages: [],
  },
  ...language,
];
