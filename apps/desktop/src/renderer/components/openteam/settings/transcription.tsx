import { InteractiveSwitch } from "./interactive-switch";
import { Input } from "../../ui/input";
import { Button } from "../../ui/button";
import { SettingsSelectContent } from "./select-content";
import {
  defaultTranscriptionSettings,
  isTranscriptionLanguageCode,
  type TranscriptionSettings,
  type TranscriptionSettingsView,
} from "@openteam/contracts/transcription";
import { Sparkles } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { LIVE_SPEEDS, LIVE_VOICES } from "@openteam/live";
import { api } from "../../../client/openteam-api";
import { liveSpeed, liveVoice, setLiveSpeed, setLiveVoice } from "../../../lib/live/live-call";
import { requestRuntimeRefresh } from "../../../lib/runtime-refresh";
import {
  MODEL_TEST_DEADLINE_MS,
  requestErrorMessage,
  withDeadline,
} from "../../../lib/request-errors";
import {
  HOSTED_TRANSCRIPTION_ENDPOINTS,
  HOSTED_TRANSCRIPTION_MODELS,
} from "../../../lib/transcription-providers";
import { Select, SelectItem, SelectTrigger, SelectValue } from "../../ui/select";
import { DeepgramMark, OpenAIMark } from "../setup/transcription-provider-marks";
import {
  SectionLabel,
  SettingsGroup,
  SettingsLoading,
  SettingsRow,
  SettingsIntro,
  SkeletonControl,
  SkeletonSwitch,
  SkeletonText,
  settingsPrimaryButton,
  settingsSecondaryButton,
  settingsInput,
  settingsSelect,
} from "./ui";
import "./transcription.css";

const languageNames = new Intl.DisplayNames(undefined, { type: "language" });
const languageLabel = (code: string) => {
  if (code === "multi") return "Multilingual";
  try {
    return languageNames.of(code) ?? code;
  } catch {
    return code;
  }
};

const inputClass = `${settingsInput} transcription-input`;

/** The form's shape, with every value still to come, while the saved settings load. */
function VoiceNotesSkeleton() {
  return (
    <SettingsLoading label="Loading voice notes">
      <SettingsGroup>
        <SettingsRow
          title="Voice notes"
          description="Enable transcription for recorded messages on desktop and iPhone."
          control={<SkeletonSwitch />}
        />
      </SettingsGroup>
      <SectionLabel>Transcription service</SectionLabel>
      <SettingsGroup className="transcription-fields">
        <SettingsRow
          title="Provider"
          stackControl
          control={<SkeletonControl className="transcription-input" width={270} />}
        />
        <SettingsRow
          title="Model"
          stackControl
          control={<SkeletonControl className="transcription-input" width={270} />}
        />
      </SettingsGroup>
      <SectionLabel>Credentials and language</SectionLabel>
      <SettingsGroup className="transcription-fields">
        <SettingsRow
          title="API key"
          stackControl
          description={<SkeletonText width={236} />}
          control={<SkeletonControl className="transcription-input" width={270} />}
        />
        <SettingsRow
          title="Language"
          stackControl
          description="Leave blank to detect automatically, or use a code such as en."
          control={<SkeletonControl className="transcription-input" width={270} />}
        />
      </SettingsGroup>
      <div className="mt-4 flex justify-end gap-2 px-2">
        <SkeletonControl width={112} />
        <SkeletonControl width={50} />
      </div>
    </SettingsLoading>
  );
}

export default function VoiceNotesSettings() {
  return <TranscriptionSettingsPanel />;
}

function TranscriptionSettingsPanel() {
  const [saved, setSaved] = useState<TranscriptionSettingsView | null>(null);
  const [draft, setDraft] = useState<TranscriptionSettings>(defaultTranscriptionSettings);
  const [apiKey, setApiKey] = useState("");
  const [removeKey, setRemoveKey] = useState(false);
  const [busy, setBusy] = useState<"load" | "save" | "check" | null>("load");
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const [customLanguage, setCustomLanguage] = useState(false);
  const [languageCatalog, setLanguageCatalog] = useState<{ key: string; codes: string[] }>();
  const { provider, baseUrl } = draft;
  const model = draft.model.trim();
  const canDiscover =
    Boolean(model) &&
    (provider !== "openai-compatible" ||
      Boolean(baseUrl && saved?.provider === provider && saved.baseUrl === baseUrl));
  const catalogKey = JSON.stringify([provider, baseUrl, model]);
  useEffect(() => {
    if (!canDiscover) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void api
        .transcriptionLanguages(provider, model, controller.signal)
        .then(({ languages }) => {
          if (!controller.signal.aborted) setLanguageCatalog({ key: catalogKey, codes: languages });
        })
        .catch(() => {
          if (!controller.signal.aborted) setLanguageCatalog({ key: catalogKey, codes: [] });
        });
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [canDiscover, catalogKey, provider, model, saved]);
  const languageOptions = [
    ...new Set([
      ...(canDiscover && languageCatalog?.key === catalogKey ? languageCatalog.codes : []),
      ...(draft.language && !customLanguage ? [draft.language] : []),
    ]),
  ].sort((a, b) => languageLabel(a).localeCompare(languageLabel(b)));

  const loadVersion = useRef(0);
  const load = useCallback(async () => {
    const version = ++loadVersion.current;
    setBusy("load");
    setMessage("");
    setFailed(false);
    try {
      const value = await withDeadline(() => api.transcriptionSettings());
      if (version !== loadVersion.current) return;
      setSaved(value);
      const untouched = !value.configured && !value.baseUrl && !value.hasApiKey;
      setDraft(
        untouched
          ? {
              ...value,
              provider: "openai",
              baseUrl: HOSTED_TRANSCRIPTION_ENDPOINTS.openai ?? "",
              model: HOSTED_TRANSCRIPTION_MODELS.openai ?? "",
            }
          : value
      );
      setFailed(false);
    } catch (error) {
      if (version !== loadVersion.current) return;
      setFailed(true);
      setMessage(requestErrorMessage(error, "Could not load transcription settings. Try again."));
    } finally {
      if (version === loadVersion.current) setBusy(null);
    }
  }, []);
  useEffect(() => {
    void load();
    return () => {
      loadVersion.current++;
    };
  }, [load]);
  const change = <K extends keyof TranscriptionSettings>(
    key: K,
    value: TranscriptionSettings[K]
  ) => {
    setDraft((current) => ({ ...current, [key]: value }));
    setMessage("");
  };
  const sameEndpoint = saved?.provider === draft.provider && saved.baseUrl === draft.baseUrl;
  const hasSavedKey = sameEndpoint && saved?.hasApiKey && !removeKey;
  const changed =
    saved &&
    (apiKey.trim() !== "" ||
      removeKey ||
      (["enabled", "provider", "baseUrl", "model", "language"] as const).some(
        (key) => saved[key] !== draft[key]
      ));
  const save = async () => {
    if (!saved) return;
    setBusy("save");
    setMessage("");
    try {
      const key = apiKey.trim();
      const value = await withDeadline(() =>
        api.updateTranscriptionSettings({
          ...draft,
          baseUrl: draft.baseUrl.trim(),
          model: draft.model.trim(),
          language: draft.language.trim(),
          ...(removeKey ? { apiKey: null } : key ? { apiKey: key } : {}),
        })
      );
      setSaved(value);
      setDraft(value);
      setApiKey("");
      setRemoveKey(false);
      requestRuntimeRefresh();
      setFailed(false);
      setMessage(
        value.configured
          ? "Saved. Voice notes are enabled on connected devices."
          : "Saved. Voice notes are disabled."
      );
    } catch (error) {
      setFailed(true);
      setMessage(requestErrorMessage(error, "Could not save transcription settings. Try again."));
    } finally {
      setBusy(null);
    }
  };
  const check = async () => {
    setBusy("check");
    setMessage("");
    try {
      const result = await withDeadline(() => api.checkTranscription(), MODEL_TEST_DEADLINE_MS);
      setFailed(result.level === "fail");
      setMessage(result.detail);
    } catch (error) {
      setFailed(true);
      setMessage(requestErrorMessage(error, "Could not check transcription. Try again."));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="transcription-settings">
      <SettingsIntro>
        Turn recordings into text you can review before sending. Shared by all apps connected to
        this server.
      </SettingsIntro>
      {!saved && busy ? (
        <VoiceNotesSkeleton />
      ) : !saved ? (
        <SettingsGroup>
          <div
            className="flex min-h-[72px] items-center gap-2 py-4 text-[13px] text-foreground-secondary"
            role="alert"
          >
            <span className="flex-1">{message}</span>
            <Button
              size="xs"
              variant="secondary"
              className={settingsSecondaryButton}
              onClick={() => void load()}
              type="button"
            >
              Try again
            </Button>
          </div>
        </SettingsGroup>
      ) : (
        <fieldset disabled={Boolean(busy)} className="settings-reveal min-w-0">
          <SettingsGroup>
            <SettingsRow
              title="Voice notes"
              description="Enable transcription for recorded messages on desktop and iPhone."
              control={
                <InteractiveSwitch
                  label="Enable voice notes"
                  checked={draft.enabled}
                  onChange={(value) => change("enabled", value)}
                />
              }
            />
          </SettingsGroup>
          <SectionLabel>Transcription service</SectionLabel>
          <SettingsGroup className="transcription-fields">
            <SettingsRow
              title="Provider"
              stackControl
              control={
                <Select
                  value={draft.provider}
                  onValueChange={(value) => {
                    const provider = value as TranscriptionSettings["provider"];
                    setDraft((current) => ({
                      ...current,
                      provider,
                      language: isTranscriptionLanguageCode(current.language, provider)
                        ? current.language
                        : "",
                      baseUrl: HOSTED_TRANSCRIPTION_ENDPOINTS[provider] ?? "",
                      model: HOSTED_TRANSCRIPTION_MODELS[provider] ?? "",
                    }));
                    setCustomLanguage(false);
                    setApiKey("");
                    setRemoveKey(false);
                    setMessage("");
                  }}
                >
                  <SelectTrigger
                    aria-label="Transcription provider"
                    className={`${settingsSelect} transcription-input`}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SettingsSelectContent>
                    <SelectItem value="openai">
                      <span className="flex items-center gap-2">
                        <OpenAIMark size={14} /> OpenAI
                      </span>
                    </SelectItem>
                    <SelectItem value="deepgram">
                      <span className="flex items-center gap-2">
                        <DeepgramMark size={14} /> Deepgram
                      </span>
                    </SelectItem>
                    <SelectItem value="openai-compatible">
                      <span className="flex items-center gap-2">
                        {/* A custom service has no brand; iPhone shows the same sparkles. */}
                        <Sparkles
                          aria-hidden
                          className="size-3.5 text-violet-500"
                          strokeWidth={1.8}
                        />
                        Custom / OpenAI-compatible
                      </span>
                    </SelectItem>
                  </SettingsSelectContent>
                </Select>
              }
            />
            {draft.provider === "openai-compatible" ? (
              <SettingsRow
                title="Base URL"
                stackControl
                description="An audio service reachable from your OpenTeam server."
                control={
                  <Input
                    className={inputClass}
                    aria-label="Transcription base URL"
                    inputMode="url"
                    spellCheck={false}
                    value={draft.baseUrl}
                    placeholder="http://audio-server:8000/v1"
                    onChange={(e) => change("baseUrl", e.target.value)}
                  />
                }
              />
            ) : null}
            <SettingsRow
              title="Model"
              stackControl
              control={
                <Input
                  className={inputClass}
                  aria-label="Transcription model"
                  spellCheck={false}
                  value={draft.model}
                  placeholder="Model ID"
                  onChange={(e) => change("model", e.target.value)}
                />
              }
            />
          </SettingsGroup>
          <SectionLabel>Credentials and language</SectionLabel>
          <SettingsGroup className="transcription-fields">
            <SettingsRow
              title="API key"
              stackControl
              description={
                removeKey
                  ? "Key will be deleted when you save."
                  : hasSavedKey
                    ? "Enter a new key to replace it."
                    : saved.hasApiKey
                      ? "Replace or delete the saved key to change endpoints."
                      : "Separate from chat sign-in. Keys stay on your server."
              }
              control={
                <div className="transcription-key flex w-[270px] max-w-full flex-wrap items-center gap-2">
                  <Input
                    className={`${inputClass} min-w-0 flex-1`}
                    type="password"
                    autoComplete="new-password"
                    aria-label="Transcription API key"
                    value={apiKey}
                    placeholder={
                      hasSavedKey
                        ? saved.apiKeySuffix
                          ? `••••${saved.apiKeySuffix}`
                          : "Key saved"
                        : "API key"
                    }
                    onChange={(e) => {
                      setApiKey(e.target.value);
                      if (e.target.value.trim()) setRemoveKey(false);
                      setMessage("");
                    }}
                  />
                  {saved.hasApiKey ? (
                    <Button
                      size="xs"
                      variant="secondary"
                      type="button"
                      className={`${settingsSecondaryButton} text-destructive`}
                      onClick={() => {
                        setRemoveKey((value) => !value);
                        setApiKey("");
                        setMessage("");
                      }}
                    >
                      {removeKey ? "Undo deletion" : "Delete key"}
                    </Button>
                  ) : null}
                </div>
              }
            />
            <SettingsRow
              title="Language"
              stackControl
              description="Choose Automatic to detect the language from the recording."
              control={
                <div className="transcription-input flex flex-col gap-2">
                  <Select
                    value={customLanguage ? "custom" : draft.language || "automatic"}
                    onValueChange={(value) => {
                      setCustomLanguage(value === "custom");
                      if (value !== "custom")
                        change("language", value === "automatic" ? "" : value);
                    }}
                  >
                    <SelectTrigger aria-label="Transcription language" className={settingsSelect}>
                      <SelectValue />
                    </SelectTrigger>
                    <SettingsSelectContent>
                      <SelectItem value="automatic">Automatic</SelectItem>
                      {languageOptions.map((code) => (
                        <SelectItem key={code} value={code}>
                          {languageLabel(code)}
                        </SelectItem>
                      ))}
                      <SelectItem value="custom">Enter a language code</SelectItem>
                    </SettingsSelectContent>
                  </Select>
                  {customLanguage && (
                    <Input
                      className={settingsInput}
                      aria-label="Transcription language code"
                      spellCheck={false}
                      value={draft.language}
                      placeholder="e.g. en"
                      onChange={(e) => change("language", e.target.value)}
                    />
                  )}
                </div>
              }
            />
          </SettingsGroup>
          <SectionLabel>Live calls</SectionLabel>
          <SettingsGroup>
            <LiveVoiceRow />
            <LiveSpeedRow />
          </SettingsGroup>
          <div className="mt-4 flex flex-wrap items-center justify-end gap-2 px-2">
            <Button
              size="xs"
              variant="secondary"
              type="button"
              className={settingsSecondaryButton}
              disabled={Boolean(busy) || Boolean(changed) || !saved.configured}
              onClick={() => void check()}
              loading={busy === "check"}
            >
              Test connection
            </Button>
            <Button
              size="xs"
              type="button"
              className={settingsPrimaryButton}
              disabled={Boolean(busy) || !changed}
              onClick={() => void save()}
              loading={busy === "save"}
            >
              Save
            </Button>
          </div>
          {message ? (
            <p
              role={failed ? "alert" : "status"}
              className={`mt-3 text-[12px] leading-5 ${failed ? "text-red-600 dark:text-red-400" : "text-foreground-secondary"}`}
            >
              {message}
            </p>
          ) : null}
        </fieldset>
      )}
    </div>
  );
}

/** The voice Live calls speak with. Saved on this device and used from the next call. */
function LiveVoiceRow() {
  const [voice, setVoice] = useState(liveVoice);
  return (
    <SettingsRow
      title="Voice"
      stackControl
      description="Live calls use OpenAI Live with the key above, or ChatGPT's voice with your ChatGPT sign-in (which has its own voice). The new voice applies from the next call."
      control={
        <Select
          value={voice}
          onValueChange={(value) => {
            setLiveVoice(value);
            setVoice(liveVoice());
          }}
        >
          <SelectTrigger aria-label="Live call voice" className={settingsSelect}>
            <SelectValue />
          </SelectTrigger>
          <SettingsSelectContent>
            {LIVE_VOICES.map((name) => (
              <SelectItem key={name} value={name}>
                {name[0]!.toUpperCase() + name.slice(1)}
              </SelectItem>
            ))}
          </SettingsSelectContent>
        </Select>
      }
    />
  );
}

/** How fast Live calls talk. Saved on this device and used from the next call. */
function LiveSpeedRow() {
  const [speed, setSpeed] = useState(liveSpeed);
  return (
    <SettingsRow
      title="Speed"
      stackControl
      control={
        <Select
          value={String(speed)}
          onValueChange={(value) => {
            setLiveSpeed(Number(value));
            setSpeed(liveSpeed());
          }}
        >
          <SelectTrigger aria-label="Live call speed" className={settingsSelect}>
            <SelectValue />
          </SelectTrigger>
          <SettingsSelectContent>
            {LIVE_SPEEDS.map((option) => (
              <SelectItem key={option.value} value={String(option.value)}>
                {option.label}
              </SelectItem>
            ))}
          </SettingsSelectContent>
        </Select>
      }
    />
  );
}
