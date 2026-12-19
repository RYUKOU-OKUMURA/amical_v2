import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/trpc/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { HaasFormattingNotice } from "@/renderer/main/components/haas-formatting-notice";

type HaasMode = "verbatim" | "intended";

export function HaasLocalSettings({ configured }: { configured: boolean }) {
  const { t } = useTranslation();
  const utils = api.useUtils();
  const configQuery = api.settings.getHaasLocalConfig.useQuery();
  const [binaryPath, setBinaryPath] = useState("");
  const [modelPath, setModelPath] = useState("");
  const [mode, setMode] = useState<HaasMode>("verbatim");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!configQuery.data) return;
    setBinaryPath(configQuery.data.binaryPath ?? "");
    setModelPath(configQuery.data.modelPath ?? "");
    setMode(configQuery.data.mode ?? "verbatim");
  }, [configQuery.data]);

  const chooseFile = api.settings.chooseHaasFile.useMutation();
  const save = api.settings.setHaasLocalConfig.useMutation({
    onSuccess: () => {
      setError("");
      toast.success(t("settings.aiModels.speech.haas.toast.saved"));
      utils.settings.getHaasLocalConfig.invalidate();
      utils.settings.getModelProvidersConfig.invalidate();
      utils.models.getModels.invalidate({ type: "speech" });
      utils.models.getTranscriptionModels.invalidate();
      utils.models.isTranscriptionAvailable.invalidate();
    },
    onError: (e) => setError(e.message),
  });

  const pick = async (kind: "binary" | "model") => {
    const path = await chooseFile.mutateAsync(kind).catch(() => null);
    if (path) (kind === "binary" ? setBinaryPath : setModelPath)(path);
  };

  const busy = save.isPending || chooseFile.isPending;
  const pathRow = (
    kind: "binary" | "model",
    value: string,
    onChange: (value: string) => void,
  ) => (
    <div className="flex flex-col gap-2 sm:flex-row">
      <Input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={t(`settings.aiModels.speech.haas.${kind}Placeholder`)}
        className="w-full sm:w-[320px]"
        disabled={busy}
      />
      <Button variant="outline" onClick={() => pick(kind)} disabled={busy}>
        {t("settings.aiModels.speech.haas.choose")}
      </Button>
    </div>
  );

  return (
    <div className="rounded-md border bg-muted/30 p-4">
      <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
        <div className="space-y-2">
          <Label className="text-base font-semibold">
            {t("settings.aiModels.speech.haas.title")}
          </Label>
          {pathRow("binary", binaryPath, setBinaryPath)}
          {pathRow("model", modelPath, setModelPath)}
          <div className="flex flex-col gap-2 sm:flex-row">
            <ToggleGroup
              type="single"
              variant="outline"
              value={mode}
              onValueChange={(value) => value && setMode(value as HaasMode)}
              disabled={busy}
            >
              <ToggleGroupItem value="verbatim" className="px-3">
                {t("settings.aiModels.speech.haas.mode.verbatim")}
              </ToggleGroupItem>
              <ToggleGroupItem value="intended" className="px-3">
                {t("settings.aiModels.speech.haas.mode.intended")}
              </ToggleGroupItem>
            </ToggleGroup>
            <Button
              variant="outline"
              onClick={() =>
                save.mutate({
                  binaryPath: binaryPath.trim(),
                  modelPath: modelPath.trim(),
                  mode,
                })
              }
              disabled={busy || !binaryPath.trim() || !modelPath.trim()}
            >
              {save.isPending && (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              )}
              {t("settings.aiModels.speech.haas.save")}
            </Button>
          </div>
          {error && <p className="text-xs text-destructive">{error}</p>}
          <HaasFormattingNotice />
        </div>
        <Badge
          variant="secondary"
          className={
            configured
              ? "w-fit text-green-500 border-green-500"
              : "w-fit text-red-500 border-red-500"
          }
        >
          {configured
            ? t("settings.aiModels.speech.haas.configured")
            : t("settings.aiModels.speech.haas.notConfigured")}
        </Badge>
      </div>
    </div>
  );
}
