import { useTranslation } from "react-i18next";
import { api } from "@/trpc/react";
import { getExternalFormattingDestination } from "@/utils/formatting-destination";

export const HAAS_MODEL_ID = "haas-ja-v1.5";

/** Shown only when Haas is the speech model and formatting sends its text off this Mac. */
export function HaasFormattingNotice() {
  const { t } = useTranslation();
  const speechModel = api.models.getDefaultModel.useQuery({ type: "speech" });
  const formatterConfig = api.settings.getFormatterConfig.useQuery();
  const defaultLanguageModel = api.models.getDefaultModel.useQuery({
    type: "language",
  });
  const languageModels = api.models.getModels.useQuery({ type: "language" });
  const providersConfig = api.settings.getModelProvidersConfig.useQuery();

  const destination =
    speechModel.data === HAAS_MODEL_ID &&
    getExternalFormattingDestination({
      formatterConfig: formatterConfig.data,
      defaultLanguageModel: defaultLanguageModel.data,
      languageModels: languageModels.data ?? [],
      providersConfig: providersConfig.data,
    });
  if (!destination) return null;

  return (
    <p className="rounded-md border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-xs text-muted-foreground">
      {t("settings.aiModels.speech.haas.formattingSends", { destination })}
    </p>
  );
}
