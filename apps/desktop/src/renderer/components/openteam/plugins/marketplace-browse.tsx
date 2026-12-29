import { ButtonPrimitive } from "../../ui/button-primitive";
import { ThisMacSection } from "./this-mac";
import type {
  PluginCatalogItemView,
  PluginConnectionView,
  PluginInstallView,
  PluginSettingsView,
} from "@openteam/contracts";
import type { PluginPrivateSkillView } from "@openteam/contracts/plugin-management";
import {
  PLUGIN_MARKETPLACE_CATEGORIES,
  pluginMatchesMarketplaceCategory,
} from "@openteam/client-core/plugin-marketplace";
import { Check, ChevronLeft, ChevronRight, Search } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "../../../client/openteam-api";
import { pluginAuthorization, pluginNeedsSetup } from "@openteam/product-core/plugin-authorization";
import { cn } from "../../../lib/cn";
import { Skeleton } from "../../ui/skeleton";
import { API_BASE } from "../../../client/http";
import { PluginMark } from "./plugin-mark";
import { MarketplaceCategories } from "./marketplace-categories";

const pill =
  "inline-flex h-[26px] shrink-0 cursor-pointer items-center justify-center gap-1 rounded-full bg-[#77777717] px-3 text-[12px] text-foreground outline-none transition-colors duration-120 ease-out hover:bg-[#7777772b] focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 disabled:cursor-default disabled:opacity-45";
const categoryLabel = (value: string) =>
  value
    .replace("Documents & Files", "Documents and Files")
    .replace("Inbox & Collaboration", "Inbox and Collaboration");
function SearchField({ query, onChange }: { query: string; onChange: (value: string) => void }) {
  return (
    <label className="relative block">
      <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-foreground-tertiary" />
      <input
        aria-label="Search plugins"
        placeholder="Search plugins"
        type="search"
        spellCheck={false}
        value={query}
        onChange={(e) => onChange(e.target.value)}
        className="h-8 w-full rounded-full border border-black/[0.055] bg-black/[0.045] pl-8 pr-3 text-[13px] outline-none placeholder:text-foreground-tertiary focus:border-black/20 dark:border-white/[0.08] dark:bg-white/[0.06]"
      />
    </label>
  );
}
function PluginRow({
  plugin,
  busy,
  subtitle,
  action,
  onOpen,
  onInstall,
  updateAvailable,
}: {
  plugin: PluginCatalogItemView;
  busy?: boolean;
  subtitle?: string;
  action?: React.ReactNode;
  onOpen: (plugin: PluginCatalogItemView) => void;
  onInstall?: (plugin: PluginCatalogItemView) => void;
  updateAvailable: boolean;
}) {
  return (
    <div className="flex min-w-0 items-center gap-3 rounded-2xl px-3 hover:bg-foreground/[0.05]" data-plugin-row="">
      <ButtonPrimitive
        aria-label={`Open ${plugin.name}${updateAvailable ? ", update available" : ""}`}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-md py-3 text-left outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500"
        onClick={() => onOpen(plugin)}
        type="button"
      >
        <PluginMark logoUrl={plugin.logoUrl} name={plugin.name} />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5 text-[13px] font-medium leading-[18px]">
            <span className="truncate" data-plugin-row-name="">{plugin.name}</span>
            {updateAvailable && <span className="size-1.5 shrink-0 rounded-full bg-blue-500" aria-hidden="true" />}
          </span>
          <span className={cn("block truncate text-[13px] leading-[18px]", updateAvailable ? "text-blue-700 dark:text-blue-300" : "text-foreground-secondary")}>
            {updateAvailable ? "Update available" : subtitle ?? plugin.description}
          </span>
        </span>
      </ButtonPrimitive>
      {action ??
        (plugin.installed ? (
          <span className="inline-flex items-center gap-1 px-1 text-[12px] text-foreground-secondary">
            <Check className="size-3 text-emerald-600" />
            Added
          </span>
        ) : (
          <ButtonPrimitive
            className={pill}
            disabled={busy}
            onClick={() => onInstall?.(plugin)}
            type="button"
            loading={busy}
          >
            Add
          </ButtonPrimitive>
        ))}
    </div>
  );
}

export function InstalledPluginsSummary({ data, updateCount, onShowInstalled }: {
  data: PluginSettingsView;
  updateCount: number;
  onShowInstalled: () => void;
}) {
  const installedCount = data.installs.length;
  const updates = updateCount ? `${updateCount} ${updateCount === 1 ? "update" : "updates"}` : null;
  return (
      <ButtonPrimitive
        aria-label={updates ? `Your plugins, ${updates} available` : "Your plugins"}
        data-installed-plugins-summary=""
        className="flex h-8 shrink-0 cursor-pointer self-start items-center gap-2 rounded-lg text-left outline-none hover:opacity-70 focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2"
        onClick={onShowInstalled}
        type="button"
      >
        <span className="flex -space-x-1">
          {data.installs.slice(0, 3).map((p) => (
            <span className="rounded-[7px] ring-2 ring-background" key={p.id}>
              <PluginMark
                name={p.name}
                size="xs"
                logoUrl={
                  p.catalog?.logoUrl ?? data.catalog.find((c) => c.key === p.pluginKey)?.logoUrl
                }
              />
            </span>
          ))}
        </span>
        <span className={cn("text-[12px]", updates ? "font-medium text-blue-700 dark:text-blue-300" : "text-foreground-secondary")}>
          {updates ?? (installedCount ? `${installedCount} installed` : "Your plugins")}
        </span>
        <ChevronRight className="size-3 text-foreground-tertiary" />
      </ButtonPrimitive>
  );
}

/**
 * Where the Marketplace's pieces sat when it last loaded, as sizes (never plugin text), plus the
 * category chips it offered (from the fixed category list). The loading Marketplace draws them,
 * so the catalog arrives in place.
 */
type MarketplaceShape = {
  v: 1;
  categories: string[];
  summary: { marks: number; label: number };
  sections: { title: number; rows: { name: number; action: number; added: boolean }[] }[];
};
const MARKETPLACE_SHAPE_KEY = `openteam:marketplace-shape:${API_BASE}`;
function readMarketplaceShape(): MarketplaceShape | null {
  try {
    const value = JSON.parse(localStorage.getItem(MARKETPLACE_SHAPE_KEY) ?? "null") as MarketplaceShape | null;
    return value?.v === 1 ? value : null;
  } catch {
    return null;
  }
}
const textWidth = (element: Element | null) => {
  if (!element) return 0;
  const range = document.createRange();
  range.selectNodeContents(element);
  return Math.round(Math.min(range.getBoundingClientRect().width, element.getBoundingClientRect().width));
};
function rememberMarketplaceShape(root: HTMLElement, categories: readonly string[]) {
  const summary = document.querySelector("[data-installed-plugins-summary]");
  const shape: MarketplaceShape = {
    v: 1,
    categories: [...categories],
    summary: {
      marks: summary?.querySelectorAll("[data-plugin-icon]").length ?? 0,
      label: textWidth(summary?.querySelector(".text-\\[12px\\]") ?? null),
    },
    sections: [...root.querySelectorAll<HTMLElement>("section[data-marketplace-section]")].map((section) => ({
      title: textWidth(section.querySelector("h3")),
      rows: [...section.querySelectorAll<HTMLElement>("[data-plugin-row]")].map((row) => {
        const action = row.lastElementChild as HTMLElement | null;
        return {
          name: textWidth(row.querySelector("[data-plugin-row-name]")),
          action: Math.round(action?.getBoundingClientRect().width ?? 46),
          added: action?.tagName !== "BUTTON",
        };
      }),
    })),
  };
  try {
    localStorage.setItem(MARKETPLACE_SHAPE_KEY, JSON.stringify(shape));
  } catch {
    // A full or blocked store only costs the next opening its remembered layout.
  }
}

// Before the Marketplace has loaded once: the featured grid's usual dozen rows.
const DEFAULT_SECTIONS: MarketplaceShape["sections"] = [
  { title: 64, rows: [56, 60, 52, 112, 92, 90, 74, 52, 54, 104, 96, 112].map((name) => ({ name, action: 46, added: false })) },
];

/** The header's "Your plugins" summary while the Marketplace loads. */
export function InstalledPluginsSummarySkeleton() {
  const summary = readMarketplaceShape()?.summary ?? { marks: 0, label: 64 };
  return (
    <span aria-hidden="true" className="flex h-8 shrink-0 items-center gap-2">
      {summary.marks > 0 && (
        <span className="flex -space-x-1">
          {Array.from({ length: summary.marks }, (_, index) => (
            <span className="rounded-[7px] ring-2 ring-background" key={index}>
              <Skeleton className="size-6 rounded-[7px]" />
            </span>
          ))}
        </span>
      )}
      <Skeleton className="h-[10px] rounded-[4px]" style={{ width: summary.label }} />
      <ChevronRight className="size-3 text-foreground-tertiary" />
    </span>
  );
}

function PluginRowSkeleton({ row }: { row: MarketplaceShape["sections"][number]["rows"][number] }) {
  return (
    <div className="flex min-w-0 items-center gap-3 rounded-2xl px-3">
      <div className="flex min-w-0 flex-1 items-center gap-2.5 py-3">
        <Skeleton className="size-10 shrink-0 rounded-[10px]" />
        <span className="min-w-0 flex-1">
          <span className="flex h-[18px] items-center">
            <Skeleton className="h-[10px] max-w-full rounded-[4px]" style={{ width: row.name }} />
          </span>
          <span className="flex h-[18px] items-center">
            <Skeleton className="h-[10px] w-full rounded-[4px]" />
          </span>
        </span>
      </div>
      {row.added ? (
        <span className="flex h-[26px] items-center px-1">
          <Skeleton className="h-[10px] rounded-[4px]" style={{ width: row.action - 8 }} />
        </span>
      ) : (
        <Skeleton className="h-[26px] shrink-0 rounded-full" style={{ width: row.action }} />
      )}
    </div>
  );
}

export function MarketplaceView({
  query,
  category,
  onQueryChange,
  onCategoryChange,
  busy,
  data,
  onInstall,
  onOpen,
  updateKeys,
}: {
  query: string;
  category: string;
  onQueryChange: (value: string) => void;
  onCategoryChange: (value: string) => void;
  busy: string | null;
  /** Null while the catalog loads: the view then draws where its pieces sat last time. */
  data: PluginSettingsView | null;
  onInstall: (plugin: PluginCatalogItemView) => void;
  onOpen: (plugin: PluginCatalogItemView) => void;
  updateKeys: ReadonlySet<string>;
}) {
  const setQuery = onQueryChange;
  const setCategory = onCategoryChange;
  const normalized = query.trim().toLocaleLowerCase();
  const list = useRef<HTMLDivElement>(null);
  const [remembered] = useState(readMarketplaceShape);
  const catalog = data?.catalog ?? [];
  const categories = data
    ? PLUGIN_MARKETPLACE_CATEGORIES.filter(
        (item) =>
          item === "All" ||
          item === category ||
          catalog.some((plugin) => pluginMatchesMarketplaceCategory(plugin, item))
      )
    : (remembered?.categories ?? PLUGIN_MARKETPLACE_CATEGORIES);
  const browsing = category === "All" && !normalized;
  const categoryKey = categories.join("|");
  useLayoutEffect(() => {
    // Only the plain browse view is what opening the Marketplace shows.
    if (data && browsing && list.current) rememberMarketplaceShape(list.current, categories);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, browsing, categoryKey]);
  const filtered = catalog.filter(
    (p) =>
      pluginMatchesMarketplaceCategory(p, category) &&
      `${p.name} ${p.description} ${p.publisher}`.toLocaleLowerCase().includes(normalized)
  );
  const grouped = category === "All" && !normalized;
  const groups = [...new Set(catalog.filter((p) => !p.featured).map((p) => p.category))];
  const sections = grouped
    ? [
        { name: "Featured", plugins: catalog.filter((p) => p.featured) },
        ...groups.map((name) => ({
          name: categoryLabel(name),
          plugins: catalog.filter((p) => !p.featured && p.category === name),
        })),
      ].filter((s) => s.plugins.length)
    : [{ name: normalized ? "Results" : category, plugins: filtered }];
  const skeletonSections = remembered?.sections.length ? remembered.sections : DEFAULT_SECTIONS;
  return (
    <div className="flex min-h-0 flex-1 flex-col px-8 pb-5 max-sm:px-5">
      <SearchField query={query} onChange={setQuery} />
      <MarketplaceCategories categories={categories} category={category} onChange={setCategory} />
      <div className="bot-scrollbar mt-7 min-h-0 flex-1 overflow-y-auto" ref={list}>
        {category === "All" ? <ThisMacSection query={query} /> : null}
        {!data && (
          <div aria-label="Loading plugins" role="status">
            {skeletonSections.map((section, index) => (
              <section aria-hidden="true" className="mb-7" key={index}>
                <div className="mb-2 flex h-5 items-center px-2">
                  <Skeleton className="h-[11px] rounded-[4px]" style={{ width: section.title }} />
                </div>
                <div className="grid grid-cols-2 gap-x-4 max-sm:grid-cols-1">
                  {section.rows.map((row, rowIndex) => (
                    <PluginRowSkeleton key={rowIndex} row={row} />
                  ))}
                </div>
              </section>
            ))}
          </div>
        )}
        {data && sections.map((section) => (
          <section className="mb-7" data-marketplace-section={grouped ? "" : undefined} key={section.name}>
            <div className="mb-2 flex items-center justify-between px-2">
              <h3 className="text-[14px] font-medium">{section.name}</h3>
            </div>
            <div className={cn("grid gap-x-4", grouped && "grid-cols-2 max-sm:grid-cols-1")}>
              {section.plugins.map((plugin) => (
                <PluginRow
                  key={plugin.key}
                  plugin={plugin}
                  busy={busy === plugin.key}
                  onOpen={onOpen}
                  onInstall={onInstall}
                  updateAvailable={plugin.installed && updateKeys.has(plugin.key)}
                />
              ))}
            </div>
          </section>
        ))}
        {data && !filtered.length && !grouped && (
          <p className="py-12 text-center text-[13px] text-foreground-secondary">
            No plugins found.
          </p>
        )}
      </div>
    </div>
  );
}

export function InstalledPluginsView({
  query,
  onQueryChange,
  data,
  busy,
  onOpen,
  onReviewUpdate,
  onManage,
  onRetry,
  catalogFallback,
  updateKeys,
}: {
  data: PluginSettingsView;
  busy: string | null;
  onOpen: (plugin: PluginCatalogItemView) => void;
  onReviewUpdate: (plugin: PluginCatalogItemView) => void;
  onManage: () => void;
  onRetry: (connection: PluginConnectionView) => void;
  catalogFallback: (install: PluginInstallView) => PluginCatalogItemView;
  query: string;
  onQueryChange: (value: string) => void;
  updateKeys: ReadonlySet<string>;
}) {
  const setQuery = onQueryChange;
  const [skills, setSkills] = useState<PluginPrivateSkillView[] | null>(null);
  const [skillError, setSkillError] = useState(false);
  useEffect(() => {
    let active = true;
    void api
      .pluginManagement()
      .then((value) => {
        if (active) setSkills(value.skills);
      })
      .catch(() => {
        if (active) setSkillError(true);
      });
    return () => {
      active = false;
    };
  }, []);
  const matches = (name: string) => name.toLowerCase().includes(query.trim().toLowerCase());
  const installs = data.installs
    .filter((plugin) => matches(plugin.name))
    .sort((a, b) => Number(updateKeys.has(b.pluginKey)) - Number(updateKeys.has(a.pluginKey)));
  return (
    <div className="flex min-h-0 flex-1 flex-col px-8 pb-6 max-sm:px-5">
      <h1 tabIndex={-1} className="mb-5 text-[16px] font-medium">Manage plugins and skills</h1>
      <SearchField query={query} onChange={setQuery} />
      <div className="bot-scrollbar mt-8 min-h-0 flex-1 overflow-y-auto">
        <section>
          <div className="mb-2 flex items-center justify-between px-2">
            <h3 className="text-[12px] text-foreground-secondary">Installed</h3>
          </div>
          <div className="grid grid-cols-2 gap-x-4 max-sm:grid-cols-1">
            {installs.map((install) => {
              const plugin =
                install.catalog ??
                data.catalog.find((p) => p.key === install.pluginKey) ??
                catalogFallback(install);
              const retry = install.connections.find((c) => c.status !== "ready");
              const connectors = new Set(install.connections.map((c) => c.connectorKey)).size;
              const subtitle = [
                connectors ? `${connectors} connector${connectors === 1 ? "" : "s"}` : "",
                plugin.skills.length
                  ? `${plugin.skills.length} skill${plugin.skills.length === 1 ? "" : "s"}`
                  : "",
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <PluginRow
                  key={install.id}
                  plugin={plugin}
                  subtitle={subtitle}
                  onOpen={onOpen}
                  updateAvailable={updateKeys.has(install.pluginKey)}
                  action={updateKeys.has(install.pluginKey) ? (
                    <ButtonPrimitive
                      aria-label={`Review update for ${plugin.name}`}
                      className={cn(pill, "bg-blue-500/10 text-blue-800 hover:bg-blue-500/20 dark:text-blue-200")}
                      onClick={() => onReviewUpdate(plugin)}
                      type="button"
                    >
                      Review update
                    </ButtonPrimitive>
                  ) : retry ? (
                      <ButtonPrimitive
                        className={pill}
                        disabled={busy === retry.id}
                        onClick={() => (pluginNeedsSetup(retry, plugin) ? onOpen(plugin) : onRetry(retry))}
                        type="button"
                        loading={busy === retry.id}
                      >
                        {pluginAuthorization(retry)
                          ? pluginAuthorization(retry)?.expired
                            ? "Try again"
                            : "Reopen"
                          : pluginNeedsSetup(retry, plugin)
                            ? "Set up"
                            : retry.auth === "oauth" && retry.status === "needs_auth"
                              ? "Authorize"
                              : "Retry"}
                      </ButtonPrimitive>
                    ) : (
                      <span className="text-[12px] text-emerald-600 dark:text-emerald-400">{install.connections.length ? "Connected" : "Added"}</span>
                    )
                  }
                />
              );
            })}
          </div>
          {!installs.length && (
            <p className="px-2 py-4 text-[13px] text-foreground-secondary">
              {query ? "No installed plugins found." : "No plugins installed yet."}
            </p>
          )}
        </section>
        <section className="mt-8">
          <div className="mb-2 flex items-center justify-between px-2">
            <h3 className="text-[12px] text-foreground-secondary">Private skills</h3>
            <ButtonPrimitive
              className="text-[12px] text-foreground-secondary hover:text-foreground"
              type="button"
              onClick={() => onManage()}
            >
              Manage skills
            </ButtonPrimitive>
          </div>
          {skills
            ?.filter((s) => matches(s.name))
            .map((skill) => (
              <ButtonPrimitive
                className="flex w-full items-center gap-3 rounded-lg px-2 py-3 text-left hover:bg-black/[0.035] dark:hover:bg-white/[0.035]"
                key={skill.id}
                onClick={() => onManage()}
                type="button"
              >
                <PluginMark name={skill.name} />
                <span className="min-w-0">
                  <span className="block text-[13px] font-medium">{skill.name}</span>
                  <span className="block truncate text-[12px] text-foreground-secondary">
                    {skill.description}
                  </span>
                </span>
              </ButtonPrimitive>
            ))}
          {(!skills || !skills.length) && (
            <p className="px-2 text-[12px] text-foreground-secondary">
              {skillError
                ? "Could not load private skills. Open Manage skills to retry."
                : skills
                  ? "No private skills yet. Create one or ask your Bot to help."
                  : "Loading private skills…"}
            </p>
          )}
        </section>
      </div>
    </div>
  );
}
