"""Read installed desktop package metadata only. Never reads account data or calls a service."""

import argparse
import json
import plistlib
import re
import struct
from pathlib import Path

# Keep the output limited to field names in memory-related client messages.
RECORDS = (
    "GrokBotMemoryFact",
    "GrokBotTeamContextLearnedEntry",
    "GrokBotTeamContextSummary",
    "GetGrokBotTeamContextSummaryResponse",
    "GrokBotTeamReviewMemoryChange",
    "GrokBotTeamReviewFolderMemoryChange",
    "GrokBotTeamReviewItem",
    "GrokBotConnectionPolicy",
    "ListGrokBotUserBotMemoriesResponse",
    "PromoteGrokBotMemoriesToTeamResponse",
)
ENUMS = ("GrokBotTeamReviewMemoryAction", "GrokBotTeamReviewItemStatus")
BUNDLES = (
    "dist/electron-main/proto.cjs",
    "dist/node-agent-coordinator/main.cjs",
    "dist/local-exec-daemon/local-exec-machine-runtime.cjs",
)
MARKERS = (
    "RecallMemory", "UpdateMemory", "ReadAgentActivity", "memoryFacts",
    "agents-bot-memory-facts", "kind:dream", "saved by a dream", "/bot/workstream/",
)


def inventory(app: Path) -> dict:
    contents = app / "Contents"
    with (contents / "Info.plist").open("rb") as f:
        version = plistlib.load(f)["CFBundleShortVersionString"]
    result = {"version": version, "fields": {}, "enums": {}, "markers": {}}
    package = contents / "Resources" / "app.asar"
    with package.open("rb") as f:
        tag, header_size, _, json_size = struct.unpack("<IIII", f.read(16))
        if tag != 4 or not 0 < json_size <= header_size - 8 <= package.stat().st_size - 16:
            raise ValueError("Unrecognized desktop package header")
        root = json.loads(f.read(json_size))
        for bundle in BUNDLES:
            entry = root
            for component in bundle.split("/"):
                entry = entry["files"][component]
            f.seek(8 + header_size + int(entry["offset"]))
            source = f.read(entry["size"]).decode("utf-8")
            result["markers"][bundle] = [key for key in MARKERS if key in source]
            if bundle != BUNDLES[0]:
                continue
            for name in RECORDS:
                match = re.search(r'"' + name + r'(\|[^"]+)"', source)
                if match:
                    result["fields"][name] = re.findall(r"\|\d+ (\w+) ", match[1])
            for name in ENUMS:
                match = re.search(r'"' + name + r'",(\[\[.*?\]\])', source)
                if match:
                    result["enums"][name] = [label for _, label in json.loads(match[1])]
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("app", type=Path, help="Installed Grok Bot.app directory")
    args = parser.parse_args()
    print(json.dumps(inventory(args.app), indent=2))
