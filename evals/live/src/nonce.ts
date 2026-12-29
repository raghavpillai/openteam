/**
 * Fresh, speakable test values per run. Each value comes with a regex that accepts the ways a voice model or
 * chat agent may render it back: "maple four seven two", "Maple 472", "maple-4-7-2", "maple four seventy-two",
 * "maple four hundred seventy-two".
 *
 * Words are common, multi-syllable and hard to mishear, so a scenario about memory or corrections is not decided by
 * speech recognition. The reference client heard the earlier picks "ember", "basil" and "quartz" as "number", "basal" and "courts".
 */
// ~100 words so a tag rarely repeats across runs: the reference client remembers earlier calls, and a reused tag ("the earlier
// lighthouse result was 351") contaminates the next run. Words with spelling variants in model transcripts
// (raccoon → "RAKOON", barbecue → "BBQ") are left out.
const WORDS = [
  "pineapple",
  "volcano",
  "umbrella",
  "dolphin",
  "telescope",
  "avocado",
  "kangaroo",
  "penguin",
  "tornado",
  "violin",
  "saxophone",
  "giraffe",
  "lighthouse",
  "waterfall",
  "butterfly",
  "harmonica",
  "cactus",
  "dinosaur",
  "snowflake",
  "trampoline",
  "mushroom",
  "pyramid",
  "submarine",
  "pancake",
  "accordion",
  "alligator",
  "armadillo",
  "asteroid",
  "avalanche",
  "ballerina",
  "banana",
  "blueberry",
  "bulldozer",
  "calculator",
  "caterpillar",
  "chameleon",
  "chimney",
  "cinnamon",
  "coconut",
  "crocodile",
  "cucumber",
  "cupcake",
  "dragonfly",
  "elephant",
  "escalator",
  "flamingo",
  "firework",
  "gondola",
  "gorilla",
  "hamburger",
  "helicopter",
  "honeycomb",
  "iceberg",
  "igloo",
  "jellyfish",
  "kayak",
  "koala",
  "ladybug",
  "lemonade",
  "lobster",
  "macaroni",
  "marshmallow",
  "meteor",
  "microscope",
  "motorcycle",
  "origami",
  "ostrich",
  "paintbrush",
  "parachute",
  "peacock",
  "pelican",
  "popcorn",
  "porcupine",
  "pretzel",
  "rainbow",
  "sandwich",
  "scarecrow",
  "skateboard",
  "spaghetti",
  "squirrel",
  "strawberry",
  "sunflower",
  "tangerine",
  "tractor",
  "tulip",
  "turtle",
  "unicorn",
  "vanilla",
  "walrus",
  "watermelon",
  "windmill",
  "xylophone",
  "zebra",
];
const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const TEENS = [
  "ten",
  "eleven",
  "twelve",
  "thirteen",
  "fourteen",
  "fifteen",
  "sixteen",
  "seventeen",
  "eighteen",
  "nineteen",
];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

const SEP = "[\\s,.-]*";

function twoDigits(n: number): string {
  if (n < 10) return ONES[n];
  if (n < 20) return TEENS[n - 10];
  return TENS[Math.floor(n / 10)] + (n % 10 ? `[\\s-]?${ONES[n % 10]}` : "");
}

/** Regex alternatives for a 3-digit number 111..999 with no zero digits. */
function numberRx(n: number): string {
  const d = String(n).split("").map(Number);
  const perDigit = d.map((x) => `(?:${ONES[x]}|${x})`).join(SEP);
  const split = `(?:${ONES[d[0]]}|${d[0]})${SEP}(?:${twoDigits(n % 100)}|${n % 100})`;
  const cardinal = `${ONES[d[0]]}${SEP}hundred${SEP}(?:and${SEP})?${twoDigits(n % 100)}`;
  return `(?:${String(n)}|${perDigit}|${split}|${cardinal})`;
}

export class Nonces {
  private used = new Set<string>();

  word(): string {
    const free = WORDS.filter((w) => !this.used.has(w));
    const w = free[Math.floor(Math.random() * free.length)];
    this.used.add(w);
    return w;
  }

  /** A code like "maple four seven two": say it as `say`, match it with `rx`. */
  code(): { say: string; rx: string; digits: string } {
    const word = this.word();
    const n = Number(Array.from({ length: 3 }, () => 1 + Math.floor(Math.random() * 9)).join(""));
    const say = `${word} ${String(n)
      .split("")
      .map((x) => ONES[Number(x)])
      .join(" ")}`;
    return { say, rx: `${word}${SEP}${numberRx(n)}`, digits: String(n) };
  }

  /** A two-digit number 21..99 with no zero digit, matched as "47", "forty-seven" or "four seven". */
  twoDigit(avoid: number[] = []): { value: number; rx: string } {
    let value = 0;
    while (!value || value % 10 === 0 || avoid.includes(value) || this.used.has(String(value)))
      value = 21 + Math.floor(Math.random() * 79);
    this.used.add(String(value));
    const [a, b] = String(value).split("").map(Number);
    return { value, rx: `(?:${value}|${twoDigits(value)}|${ONES[a]}${SEP}${ONES[b]})` };
  }

  /** A round number in [lo, hi] (multiple of ten, e.g. 340), matched as "340", "three forty", "three hundred and forty". */
  number(lo: number, hi: number, avoid: number[] = []): { value: number; rx: string } {
    const options: number[] = [];
    for (let v = Math.ceil(lo / 10) * 10; v <= hi; v += 10)
      if (v >= 110 && v <= 990 && String(v)[1] !== "0" && !avoid.includes(v)) options.push(v);
    const value = options[Math.floor(Math.random() * options.length)];
    const d = String(value).split("").map(Number);
    const tens = d[1] === 1 ? "ten" : TENS[d[1]];
    return { value, rx: `(?:${value}|${ONES[d[0]]}${SEP}(?:hundred${SEP}(?:and${SEP})?)?${tens})` };
  }
}

/** Questions that need no tools and no personal data, for keeping a call going between probes. */
export const FILLER = [
  "Give me one quick tip for staying focused in the afternoon.",
  "What's a good way to remember someone's name after meeting them?",
  "In one sentence, why is the sky blue?",
  "What's a simple dinner I could make in fifteen minutes?",
  "Name one stretch I can do at my desk.",
  "What's the difference between weather and climate, briefly?",
  "Give me a short tip for writing clearer emails.",
  "How long should a power nap be?",
  "What's one good question to ask at the start of a meeting?",
  "Why do onions make you cry, in a sentence?",
  "Suggest a name for a small herb garden.",
  "What's a quick way to cool down a hot drink?",
  "How many minutes is a good walking break?",
  "What's one thing that helps with jet lag?",
  "Give me a one line pep talk for a long day.",
  "What's a good indoor plant that needs little light?",
  "In a sentence, how do noise cancelling headphones work?",
  "What's a polite way to end a long phone call?",
  "Give me one tip for a better morning routine.",
  "What's the best way to keep bread fresh?",
  "Why do cats purr, briefly?",
  "Suggest a quick warm up before a run.",
  "What's one easy way to drink more water?",
  "In a sentence, what makes a good password?",
  "What's a good board game for two people?",
  "How do I get a coffee stain out of a shirt?",
  "What's one habit that helps with sleep?",
  "Give me a fun fact about octopuses.",
  "What should I pack for a one night trip?",
  "Suggest a short book genre for a flight.",
  "What's a quick way to tidy a messy desk?",
  "How do I keep my phone battery healthy?",
  "Give me one tip for public speaking.",
  "What's a good snack that isn't too sweet?",
  "Why do leaves change color in autumn, briefly?",
  "What's a nice gesture for a coworker's birthday?",
  "How often should I water a cactus?",
  "Give me one tip for learning a new language.",
  "What's a good way to start a journal?",
  "In a sentence, what is compound interest?",
];
