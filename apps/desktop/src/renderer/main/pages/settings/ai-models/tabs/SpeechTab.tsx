"use client";
import { ComponentProps, useEffect, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import DefaultModelCombobox from "../components/default-model-combobox";
import { HaasLocalSettings } from "../components/haas-local-settings";
import { HAAS_MODEL_ID } from "@/renderer/main/components/haas-formatting-notice";
import { Avatar, AvatarImage, AvatarFallback } from "@/components/ui/avatar";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Download,
  Zap,
  Circle,
  Square,
  Loader2,
  Trash2,
  LogIn,
  Cloud,
} from "lucide-react";
import { DynamicIcon } from "lucide-react/dynamic";
import { Button } from "@/components/ui/button";
import {
  TooltipContent,
  Tooltip,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogAction,
  AlertDialogCancel,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { DownloadProgress } from "@/constants/models";
import { Progress } from "@/components/ui/progress";
import { api } from "@/trpc/react";
import { useTranslation } from "react-i18next";
import { formatDistanceToNow } from "date-fns";
import { ja } from "date-fns/locale";
import { getGroqRateLimitUsagePercent } from "@/utils/groq-rate-limit";

const SpeedRating = ({ rating }: { rating: number }) => {
  const fullIcons = Math.floor(rating);
  const hasHalf = rating % 1 !== 0;

  return (
    <div className="flex items-center gap-1">
      {Array.from({ length: 5 }, (_, i) => {
        if (i < fullIcons) {
          return (
            <Zap key={i} className="w-4 h-4 fill-yellow-400 text-yellow-400" />
          );
        } else if (i === fullIcons && hasHalf) {
          return (
            <div key={i} className="relative w-4 h-4">
              <Zap className="w-4 h-4 text-gray-300" />
              <div className="absolute inset-0 overflow-hidden w-1/2">
                <Zap className="w-4 h-4 fill-yellow-400 text-yellow-400" />
              </div>
            </div>
          );
        } else {
          return <Zap key={i} className="w-4 h-4 text-gray-300" />;
        }
      })}
      <span className="text-sm text-muted-foreground ml-1">{rating}</span>
    </div>
  );
};

const AccuracyRating = ({ rating }: { rating: number }) => {
  const fullIcons = Math.floor(rating);
  const hasHalf = rating % 1 !== 0;

  return (
    <div className="flex items-center gap-1">
      {Array.from({ length: 5 }, (_, i) => {
        if (i < fullIcons) {
          return (
            <Circle key={i} className="w-4 h-4 fill-green-500 text-green-500" />
          );
        } else if (i === fullIcons && hasHalf) {
          return (
            <div key={i} className="relative w-4 h-4">
              <Circle className="w-4 h-4 text-gray-300" />
              <div className="absolute inset-0 overflow-hidden w-1/2">
                <Circle className="w-4 h-4 fill-green-500 text-green-500" />
              </div>
            </div>
          );
        } else {
          return <Circle key={i} className="w-4 h-4 text-gray-300" />;
        }
      })}
      <span className="text-sm text-muted-foreground ml-1">{rating}</span>
    </div>
  );
};

export default function SpeechTab() {
  const { t, i18n } = useTranslation();
  const [downloadProgress, setDownloadProgress] = useState<
    Record<string, DownloadProgress>
  >({});
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [modelToDelete, setModelToDelete] = useState<string | null>(null);
  const [showLoginDialog, setShowLoginDialog] = useState(false);
  const [pendingCloudModel, setPendingCloudModel] = useState<string | null>(
    null,
  );
  const [isAuthenticated, setIsAuthenticated] = useState<boolean | undefined>(
    undefined,
  );
  const [groqApiKey, setGroqApiKey] = useState("");
  const [groqValidationError, setGroqValidationError] = useState("");
  const [aquaApiKey, setAquaApiKey] = useState("");
  const [aquaValidationError, setAquaValidationError] = useState("");

  // tRPC queries
  const availableModelsQuery = api.models.getAvailableModels.useQuery();
  const downloadedModelsQuery = api.models.getDownloadedModels.useQuery();
  const activeDownloadsQuery = api.models.getActiveDownloads.useQuery();
  const isTranscriptionAvailableQuery =
    api.models.isTranscriptionAvailable.useQuery();
  const selectedModelQuery = api.models.getSelectedModel.useQuery();
  const modelProvidersConfigQuery =
    api.settings.getModelProvidersConfig.useQuery();
  const selectableModelsQuery = api.models.getModels.useQuery({
    type: "speech",
    selectable: true,
  });

  const utils = api.useUtils();

  const groqRateLimitQuery = api.settings.getGroqRateLimitStatus.useQuery(
    undefined,
    {
      enabled: Boolean(modelProvidersConfigQuery.data?.groq?.apiKey),
      refetchInterval: 60_000,
    },
  );

  const refreshGroqRateLimitMutation =
    api.settings.refreshGroqRateLimit.useMutation({
      onSuccess: () => {
        utils.settings.getGroqRateLimitStatus.invalidate();
      },
      onError: (error) => {
        toast.error(
          error.message ||
            t("settings.aiModels.speech.groq.rateLimit.refreshFailed"),
        );
      },
    });

  // tRPC mutations
  const downloadModelMutation = api.models.downloadModel.useMutation({
    onSuccess: () => {
      utils.models.getDownloadedModels.invalidate();
      utils.models.getActiveDownloads.invalidate();
    },
    onError: (error) => {
      console.error("Failed to start download:", error);
      toast.error(t("settings.aiModels.speech.toast.downloadStartFailed"));
    },
  });

  const cancelDownloadMutation = api.models.cancelDownload.useMutation({
    onSuccess: () => {
      utils.models.getActiveDownloads.invalidate();
    },
    onError: (error) => {
      console.error("Failed to cancel download:", error);
      toast.error(t("settings.aiModels.speech.toast.downloadCancelFailed"));
    },
  });

  const deleteModelMutation = api.models.deleteModel.useMutation({
    onSuccess: () => {
      utils.models.getDownloadedModels.invalidate();
      setShowDeleteDialog(false);
      setModelToDelete(null);
    },
    onError: (error) => {
      console.error("Failed to delete model:", error);
      toast.error(t("settings.aiModels.speech.toast.deleteFailed"));
      setShowDeleteDialog(false);
      setModelToDelete(null);
    },
  });

  const setSelectedModelMutation = api.models.setSelectedModel.useMutation({
    onSuccess: (_data, variables) => {
      utils.models.getSelectedModel.invalidate();
      if (variables.modelId === "amical-cloud") {
        toast.success(t("settings.aiModels.speech.toast.cloudSelected"));
      }
    },
    onError: (error) => {
      console.error("Failed to select model:", error);
      toast.error(t("settings.aiModels.speech.toast.selectFailed"));
    },
  });

  const setGroqConfigMutation = api.settings.setGroqConfig.useMutation({
    onSuccess: () => {
      toast.success(t("settings.aiModels.speech.groq.toast.saved"));
      setGroqValidationError("");
      utils.settings.getModelProvidersConfig.invalidate();
      utils.settings.getGroqRateLimitStatus.invalidate();
      utils.models.getModels.invalidate({ type: "speech" });
      utils.models.getTranscriptionModels.invalidate();
      utils.models.isTranscriptionAvailable.invalidate();
    },
    onError: (error) => {
      console.error("Failed to save Groq config:", error);
      toast.error(t("settings.aiModels.speech.groq.toast.saveFailed"));
    },
  });

  const removeGroqConfigMutation = api.settings.removeGroqConfig.useMutation({
    onSuccess: () => {
      toast.success(t("settings.aiModels.speech.groq.toast.removed"));
      setGroqApiKey("");
      setGroqValidationError("");
      utils.settings.getModelProvidersConfig.invalidate();
      utils.settings.getGroqRateLimitStatus.invalidate();
      utils.models.getModels.invalidate({ type: "speech" });
      utils.models.getTranscriptionModels.invalidate();
      utils.models.isTranscriptionAvailable.invalidate();
      if (selectedModelQuery.data?.startsWith("groq-")) {
        setSelectedModelMutation.mutate({ modelId: null });
      }
    },
    onError: (error) => {
      console.error("Failed to remove Groq config:", error);
      toast.error(t("settings.aiModels.speech.groq.toast.removeFailed"));
    },
  });

  const validateGroqMutation = api.models.validateGroqConnection.useMutation({
    onSuccess: (result) => {
      if (!result.success) {
        const message =
          result.error || t("settings.aiModels.speech.groq.validationFailed");
        setGroqValidationError(message);
        toast.error(message);
        return;
      }

      utils.settings.getGroqRateLimitStatus.invalidate();

      setGroqConfigMutation.mutate({
        apiKey: groqApiKey.trim(),
        baseURL: "https://api.groq.com/openai/v1",
      });
    },
    onError: (error) => {
      console.error("Failed to validate Groq config:", error);
      setGroqValidationError(error.message);
      toast.error(t("settings.aiModels.speech.groq.toast.validationError"));
    },
  });

  const setAquaConfigMutation = api.settings.setAquaConfig.useMutation({
    onSuccess: () => {
      toast.success(t("settings.aiModels.speech.aqua.toast.saved"));
      setAquaValidationError("");
      utils.settings.getModelProvidersConfig.invalidate();
      utils.models.getModels.invalidate({ type: "speech" });
      utils.models.getTranscriptionModels.invalidate();
      utils.models.isTranscriptionAvailable.invalidate();
    },
    onError: (error) => {
      console.error("Failed to save Aqua config:", error);
      toast.error(t("settings.aiModels.speech.aqua.toast.saveFailed"));
    },
  });

  const removeAquaConfigMutation = api.settings.removeAquaConfig.useMutation({
    onSuccess: () => {
      toast.success(t("settings.aiModels.speech.aqua.toast.removed"));
      setAquaApiKey("");
      setAquaValidationError("");
      utils.settings.getModelProvidersConfig.invalidate();
      utils.models.getModels.invalidate({ type: "speech" });
      utils.models.getTranscriptionModels.invalidate();
      utils.models.isTranscriptionAvailable.invalidate();
      if (selectedModelQuery.data?.startsWith("aqua-")) {
        setSelectedModelMutation.mutate({ modelId: null });
      }
    },
    onError: (error) => {
      console.error("Failed to remove Aqua config:", error);
      toast.error(t("settings.aiModels.speech.aqua.toast.removeFailed"));
    },
  });

  const validateAquaMutation = api.models.validateAquaConnection.useMutation({
    onSuccess: (result) => {
      if (!result.success) {
        const message =
          result.error || t("settings.aiModels.speech.aqua.validationFailed");
        setAquaValidationError(message);
        toast.error(message);
        return;
      }

      setAquaConfigMutation.mutate({
        apiKey: aquaApiKey.trim(),
        baseURL: "https://api.aquavoice.com/api/v1",
      });
    },
    onError: (error) => {
      console.error("Failed to validate Aqua config:", error);
      setAquaValidationError(error.message);
      toast.error(t("settings.aiModels.speech.aqua.toast.validationError"));
    },
  });

  // Auth mutations
  const loginMutation = api.auth.login.useMutation({
    onSuccess: () => {
      toast.info(t("settings.aiModels.speech.toast.loginInBrowser"));
    },
    onError: (error) => {
      console.error("Failed to initiate login:", error);
      toast.error(t("settings.aiModels.speech.toast.loginStartFailed"));
    },
  });

  // Initialize active downloads progress on load
  useEffect(() => {
    if (activeDownloadsQuery.data) {
      const progressMap: Record<string, DownloadProgress> = {};
      activeDownloadsQuery.data.forEach((download) => {
        progressMap[download.modelId] = download;
      });
      setDownloadProgress(progressMap);
    }
  }, [activeDownloadsQuery.data]);

  useEffect(() => {
    const configuredKey = modelProvidersConfigQuery.data?.groq?.apiKey ?? "";
    setGroqApiKey(configuredKey);
  }, [modelProvidersConfigQuery.data?.groq?.apiKey]);

  useEffect(() => {
    const configuredKey = modelProvidersConfigQuery.data?.aqua?.apiKey ?? "";
    setAquaApiKey(configuredKey);
  }, [modelProvidersConfigQuery.data?.aqua?.apiKey]);

  // Set up tRPC subscriptions for real-time download updates
  api.models.onDownloadProgress.useSubscription(undefined, {
    onData: ({ modelId, progress }) => {
      setDownloadProgress((prev) => ({ ...prev, [modelId]: progress }));
    },
    onError: (error) => {
      console.error("Download progress subscription error:", error);
    },
  });

  api.models.onDownloadComplete.useSubscription(undefined, {
    onData: ({ modelId }) => {
      setDownloadProgress((prev) => {
        const newProgress = { ...prev };
        delete newProgress[modelId];
        return newProgress;
      });
      utils.models.getDownloadedModels.invalidate();
      utils.models.getActiveDownloads.invalidate();
      // Also invalidate selected model in case of auto-selection
      utils.models.getSelectedModel.invalidate();
    },
    onError: (error) => {
      console.error("Download complete subscription error:", error);
    },
  });

  api.models.onDownloadError.useSubscription(undefined, {
    onData: ({ modelId, error }) => {
      setDownloadProgress((prev) => {
        const newProgress = { ...prev };
        delete newProgress[modelId];
        return newProgress;
      });
      toast.error(
        t("settings.aiModels.speech.toast.downloadFailed", { message: error }),
      );
      utils.models.getActiveDownloads.invalidate();
    },
    onError: (error) => {
      console.error("Download error subscription error:", error);
    },
  });

  api.models.onDownloadCancelled.useSubscription(undefined, {
    onData: ({ modelId }) => {
      setDownloadProgress((prev) => {
        const newProgress = { ...prev };
        delete newProgress[modelId];
        return newProgress;
      });
      utils.models.getActiveDownloads.invalidate();
    },
    onError: (error) => {
      console.error("Download cancelled subscription error:", error);
    },
  });

  api.models.onModelDeleted.useSubscription(undefined, {
    onData: () => {
      utils.models.getDownloadedModels.invalidate();
    },
    onError: (error) => {
      console.error("Model deleted subscription error:", error);
    },
  });

  // Auth state subscription - update auth state and handle pending cloud model selection
  api.auth.onAuthStateChange.useSubscription(undefined, {
    onData: (authState) => {
      setIsAuthenticated(authState.isAuthenticated);

      if (authState.isAuthenticated && pendingCloudModel) {
        toast.success(t("settings.aiModels.speech.toast.loginSuccess"));
        setSelectedModelMutation.mutate({ modelId: pendingCloudModel });
        setPendingCloudModel(null);
      }
    },
    onError: (error) => {
      console.error("Auth state subscription error:", error);
    },
  });

  const handleDownload = async (modelId: string, event?: React.MouseEvent) => {
    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }

    try {
      await downloadModelMutation.mutateAsync({ modelId });
      console.log("Download started for:", modelId);
    } catch (err) {
      console.error("Failed to start download:", err);
      // Error is already handled by the mutation's onError
    }
  };

  const handleCancelDownload = async (
    modelId: string,
    event?: React.MouseEvent,
  ) => {
    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }

    try {
      await cancelDownloadMutation.mutateAsync({ modelId });
      console.log("Cancel download successful for:", modelId);
    } catch (err) {
      console.error("Failed to cancel download:", err);
      // Error is already handled by the mutation's onError
    }
  };

  const handleDeleteClick = (modelId: string, event?: React.MouseEvent) => {
    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }
    setModelToDelete(modelId);
    setShowDeleteDialog(true);
  };

  const handleDeleteConfirm = async () => {
    if (!modelToDelete) return;

    try {
      await deleteModelMutation.mutateAsync({ modelId: modelToDelete });
    } catch (err) {
      console.error("Failed to delete model:", err);
      // Error is already handled by the mutation's onError
    }
  };

  const handleDeleteCancel = () => {
    setShowDeleteDialog(false);
    setModelToDelete(null);
  };

  const handleSelectModel = async (modelId: string) => {
    // Check if this is a cloud model
    const model = availableModels.find((m) => m.id === modelId);
    const isCloudModel = model?.provider === "Amical Cloud";
    const isGroqModel = model?.provider === "Groq";
    const isAquaModel = model?.provider === "Aqua";
    const isHaasModel = model?.id === HAAS_MODEL_ID;

    // If cloud model and not authenticated, show login dialog
    if (isCloudModel && !isAuthenticated) {
      setPendingCloudModel(modelId);
      setShowLoginDialog(true);
      return;
    }

    if (isGroqModel && !isGroqConfigured) {
      toast.error(t("settings.aiModels.speech.groq.toast.connectFirst"));
      return;
    }

    if (isAquaModel && !isAquaConfigured) {
      toast.error(t("settings.aiModels.speech.aqua.toast.connectFirst"));
      return;
    }

    if (isHaasModel && !isHaasConfigured) {
      toast.error(t("settings.aiModels.speech.haas.toast.configureFirst"));
      return;
    }

    try {
      await setSelectedModelMutation.mutateAsync({ modelId });
    } catch (err) {
      console.error("Failed to select model:", err);
      // Error is already handled by the mutation's onError
    }
  };

  const handleGroqConnect = () => {
    const trimmedApiKey = groqApiKey.trim();
    if (!trimmedApiKey) {
      setGroqValidationError(t("settings.aiModels.speech.groq.required"));
      return;
    }

    setGroqValidationError("");
    validateGroqMutation.mutate({
      apiKey: trimmedApiKey,
      baseURL: "https://api.groq.com/openai/v1",
    });
  };

  const handleAquaConnect = () => {
    const trimmedApiKey = aquaApiKey.trim();
    if (!trimmedApiKey) {
      setAquaValidationError(t("settings.aiModels.speech.aqua.required"));
      return;
    }

    setAquaValidationError("");
    validateAquaMutation.mutate({
      apiKey: trimmedApiKey,
      baseURL: "https://api.aquavoice.com/api/v1",
    });
  };

  const handleLogin = async () => {
    try {
      await loginMutation.mutateAsync();
      setShowLoginDialog(false);
      toast.info(t("settings.aiModels.speech.toast.loginInBrowser"));
      // Auth state subscription will handle the rest when login completes
    } catch (err) {
      console.error("Failed to login:", err);
      toast.error(t("settings.aiModels.speech.toast.loginStartFailed"));
    }
  };

  // Loading state
  const loading =
    availableModelsQuery.isLoading ||
    downloadedModelsQuery.isLoading ||
    isTranscriptionAvailableQuery.isLoading ||
    selectedModelQuery.isLoading ||
    modelProvidersConfigQuery.isLoading;

  // Data from queries
  const availableModels = availableModelsQuery.data || [];
  const downloadedModels = downloadedModelsQuery.data || {};
  const isTranscriptionAvailable = isTranscriptionAvailableQuery.data || false;
  const selectedModel = selectedModelQuery.data;
  const isGroqConfigured = Boolean(
    modelProvidersConfigQuery.data?.groq?.apiKey,
  );
  const isAquaConfigured = Boolean(
    modelProvidersConfigQuery.data?.aqua?.apiKey,
  );
  const isHaasConfigured = Boolean(
    selectableModelsQuery.data?.some((m) => m.id === HAAS_MODEL_ID),
  );
  const groqBusy =
    validateGroqMutation.isPending ||
    setGroqConfigMutation.isPending ||
    removeGroqConfigMutation.isPending ||
    refreshGroqRateLimitMutation.isPending;
  const groqRateLimitStatus = groqRateLimitQuery.data ?? null;
  const groqRateLimitUsagePercent = groqRateLimitStatus
    ? getGroqRateLimitUsagePercent(groqRateLimitStatus)
    : 0;
  const isGroqRateLimitLow =
    groqRateLimitStatus !== null &&
    groqRateLimitStatus.limitRequests > 0 &&
    groqRateLimitStatus.remainingRequests / groqRateLimitStatus.limitRequests <
      0.1;
  const aquaBusy =
    validateAquaMutation.isPending ||
    setAquaConfigMutation.isPending ||
    removeAquaConfigMutation.isPending;

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <Loader2 className="w-8 h-8 animate-spin" />
        <span className="ml-2">{t("settings.aiModels.speech.loading")}</span>
      </div>
    );
  }
  return (
    <>
      <Card>
        <CardContent className="space-y-6">
          {/* Default model picker using unified component */}
          <DefaultModelCombobox
            modelType="speech"
            title={t("settings.aiModels.defaultModels.speech")}
          />

          <div className="rounded-md border bg-muted/30 p-4">
            <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
              <div className="space-y-2">
                <Label className="text-base font-semibold">
                  {t("settings.aiModels.speech.groq.title")}
                </Label>
                <p className="text-xs text-muted-foreground">
                  {t("settings.aiModels.speech.groq.description")}
                </p>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <Input
                    type="password"
                    value={groqApiKey}
                    onChange={(event) => setGroqApiKey(event.target.value)}
                    placeholder={t("settings.aiModels.speech.groq.placeholder")}
                    className="w-full sm:w-[320px]"
                    disabled={groqBusy}
                  />
                  <Button
                    variant="outline"
                    onClick={handleGroqConnect}
                    disabled={groqBusy || !groqApiKey.trim()}
                  >
                    {groqBusy ? (
                      <>
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                        {t("settings.aiModels.speech.groq.connecting")}
                      </>
                    ) : isGroqConfigured ? (
                      t("settings.aiModels.speech.groq.updateKey")
                    ) : (
                      t("settings.aiModels.speech.groq.connect")
                    )}
                  </Button>
                  {isGroqConfigured && (
                    <Button
                      variant="outline"
                      onClick={() => removeGroqConfigMutation.mutate()}
                      disabled={groqBusy}
                    >
                      {t("settings.aiModels.speech.groq.remove")}
                    </Button>
                  )}
                </div>
                {groqValidationError && (
                  <p className="text-xs text-destructive">
                    {groqValidationError}
                  </p>
                )}
                {isGroqConfigured && (
                  <div className="space-y-3 rounded-md border bg-background/60 p-3">
                    <p className="text-sm font-medium">
                      {t("settings.aiModels.speech.groq.rateLimit.title")}
                    </p>
                    {groqRateLimitStatus ? (
                      <>
                        <Progress
                          value={groqRateLimitUsagePercent}
                          className={
                            isGroqRateLimitLow
                              ? "[&_[data-slot=progress-indicator]]:bg-amber-500"
                              : undefined
                          }
                        />
                        <p className="text-sm text-muted-foreground">
                          {t(
                            "settings.aiModels.speech.groq.rateLimit.requestsToday",
                            {
                              remaining:
                                groqRateLimitStatus.remainingRequests.toLocaleString(),
                              limit:
                                groqRateLimitStatus.limitRequests.toLocaleString(),
                            },
                          )}
                        </p>
                        {groqRateLimitStatus.resetRequestsText && (
                          <p className="text-xs text-muted-foreground">
                            {t(
                              "settings.aiModels.speech.groq.rateLimit.resetsIn",
                              {
                                time: groqRateLimitStatus.resetRequestsText,
                              },
                            )}
                          </p>
                        )}
                        <p className="text-xs text-muted-foreground">
                          {t(
                            "settings.aiModels.speech.groq.rateLimit.lastUpdated",
                            {
                              time: formatDistanceToNow(
                                new Date(groqRateLimitStatus.updatedAt),
                                {
                                  locale: i18n.language.startsWith("ja")
                                    ? ja
                                    : undefined,
                                },
                              ),
                            },
                          )}
                        </p>
                      </>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        {t("settings.aiModels.speech.groq.rateLimit.empty")}
                      </p>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => refreshGroqRateLimitMutation.mutate()}
                        disabled={groqBusy}
                      >
                        {refreshGroqRateLimitMutation.isPending ? (
                          <>
                            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                            {t(
                              "settings.aiModels.speech.groq.rateLimit.refreshing",
                            )}
                          </>
                        ) : (
                          t("settings.aiModels.speech.groq.rateLimit.refresh")
                        )}
                      </Button>
                      <Button
                        variant="link"
                        size="sm"
                        className="h-auto px-0"
                        onClick={() =>
                          void window.electronAPI.openExternal(
                            "https://console.groq.com/settings/limits",
                          )
                        }
                      >
                        {t(
                          "settings.aiModels.speech.groq.rateLimit.consoleLink",
                        )}
                      </Button>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {t("settings.aiModels.speech.groq.rateLimit.footnote")}
                    </p>
                  </div>
                )}
              </div>
              <Badge
                variant="secondary"
                className={
                  isGroqConfigured
                    ? "w-fit text-green-500 border-green-500"
                    : "w-fit text-red-500 border-red-500"
                }
              >
                {isGroqConfigured
                  ? t("settings.aiModels.speech.groq.connected")
                  : t("settings.aiModels.speech.groq.notConnected")}
              </Badge>
            </div>
          </div>

          <div className="rounded-md border bg-muted/30 p-4">
            <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
              <div className="space-y-2">
                <Label className="text-base font-semibold">
                  {t("settings.aiModels.speech.aqua.title")}
                </Label>
                <p className="text-xs text-muted-foreground">
                  {t("settings.aiModels.speech.aqua.description")}
                </p>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <Input
                    type="password"
                    value={aquaApiKey}
                    onChange={(event) => setAquaApiKey(event.target.value)}
                    placeholder={t("settings.aiModels.speech.aqua.placeholder")}
                    className="w-full sm:w-[320px]"
                    disabled={aquaBusy}
                  />
                  <Button
                    variant="outline"
                    onClick={handleAquaConnect}
                    disabled={aquaBusy || !aquaApiKey.trim()}
                  >
                    {aquaBusy ? (
                      <>
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                        {t("settings.aiModels.speech.aqua.connecting")}
                      </>
                    ) : isAquaConfigured ? (
                      t("settings.aiModels.speech.aqua.updateKey")
                    ) : (
                      t("settings.aiModels.speech.aqua.connect")
                    )}
                  </Button>
                  {isAquaConfigured && (
                    <Button
                      variant="outline"
                      onClick={() => removeAquaConfigMutation.mutate()}
                      disabled={aquaBusy}
                    >
                      {t("settings.aiModels.speech.aqua.remove")}
                    </Button>
                  )}
                </div>
                {aquaValidationError && (
                  <p className="text-xs text-destructive">
                    {aquaValidationError}
                  </p>
                )}
              </div>
              <Badge
                variant="secondary"
                className={
                  isAquaConfigured
                    ? "w-fit text-green-500 border-green-500"
                    : "w-fit text-red-500 border-red-500"
                }
              >
                {isAquaConfigured
                  ? t("settings.aiModels.speech.aqua.connected")
                  : t("settings.aiModels.speech.aqua.notConnected")}
              </Badge>
            </div>
          </div>

          <HaasLocalSettings configured={isHaasConfigured} />

          <div>
            <Label className="text-lg font-semibold mb-2 block">
              {t("settings.aiModels.speech.availableModels")}
            </Label>
            <div className="divide-y border rounded-md bg-muted/30">
              <TooltipProvider>
                <RadioGroup
                  value={selectedModel || ""}
                  onValueChange={handleSelectModel}
                >
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>
                          {t("settings.aiModels.speech.table.model")}
                        </TableHead>
                        <TableHead>
                          {t("settings.aiModels.speech.table.features")}
                        </TableHead>
                        <TableHead>
                          {t("settings.aiModels.speech.table.speed")}
                        </TableHead>
                        <TableHead>
                          {t("settings.aiModels.speech.table.accuracy")}
                        </TableHead>
                        <TableHead></TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {availableModels.map((model) => {
                        const isDownloaded = !!downloadedModels[model.id];
                        const progress = downloadProgress[model.id];
                        const isDownloading =
                          progress?.status === "downloading";
                        const isCloudModel = model.provider === "Amical Cloud";
                        const isGroqModel = model.provider === "Groq";
                        const isAquaModel = model.provider === "Aqua";
                        const isHaasModel = model.id === HAAS_MODEL_ID;
                        const skipDownloadActions =
                          isGroqModel || isAquaModel || isHaasModel;

                        // Cloud models can be selected if authenticated, local models need to be downloaded
                        const canSelect = isCloudModel
                          ? (isAuthenticated ?? false)
                          : isGroqModel
                            ? isGroqConfigured
                            : isAquaModel
                              ? isAquaConfigured
                              : isHaasModel
                                ? isHaasConfigured
                                : isDownloaded && isTranscriptionAvailable;

                        return (
                          <TableRow
                            key={model.id}
                            className={`hover:bg-muted/50 ${canSelect ? "cursor-pointer" : ""}`}
                            onClick={() =>
                              canSelect && handleSelectModel(model.id)
                            }
                          >
                            <TableCell>
                              <div className="flex items-center space-x-3">
                                <RadioGroupItem
                                  value={model.id}
                                  id={model.id}
                                  disabled={!canSelect}
                                />
                                <div>
                                  <Label
                                    htmlFor={model.id}
                                    className="font-semibold cursor-pointer"
                                  >
                                    {model.name}
                                  </Label>
                                  <div className="flex items-center gap-2 text-sm text-muted-foreground mt-1">
                                    <Avatar className="w-4 h-4">
                                      <AvatarImage
                                        src={model.providerIcon}
                                        alt={t(
                                          "settings.aiModels.speech.providerIconAlt",
                                          { provider: model.provider },
                                        )}
                                      />
                                      <AvatarFallback className="text-xs">
                                        {model.provider.charAt(0).toUpperCase()}
                                      </AvatarFallback>
                                    </Avatar>
                                    <span>{model.provider}</span>
                                  </div>
                                  {isCloudModel && (
                                    <div className="mt-1">
                                      <Tooltip>
                                        <TooltipTrigger asChild>
                                          <Badge
                                            variant="secondary"
                                            className="text-[10px] px-1.5 py-0"
                                          >
                                            {t(
                                              "settings.aiModels.speech.cloudFormatting.badge",
                                            )}
                                          </Badge>
                                        </TooltipTrigger>
                                        <TooltipContent>
                                          {t(
                                            "settings.aiModels.speech.cloudFormatting.tooltip",
                                          )}
                                        </TooltipContent>
                                      </Tooltip>
                                    </div>
                                  )}
                                  {isGroqModel && (
                                    <div className="mt-1">
                                      <Badge
                                        variant="secondary"
                                        className="text-[10px] px-1.5 py-0"
                                      >
                                        {t(
                                          "settings.aiModels.speech.groq.badge",
                                        )}
                                      </Badge>
                                    </div>
                                  )}
                                  {isAquaModel && (
                                    <div className="mt-1">
                                      <Badge
                                        variant="secondary"
                                        className="text-[10px] px-1.5 py-0"
                                      >
                                        {t(
                                          "settings.aiModels.speech.aqua.badge",
                                        )}
                                      </Badge>
                                    </div>
                                  )}
                                  {isHaasModel && (
                                    <div className="mt-1">
                                      <Badge
                                        variant="secondary"
                                        className="text-[10px] px-1.5 py-0"
                                      >
                                        {t(
                                          "settings.aiModels.speech.haas.badge",
                                        )}
                                      </Badge>
                                    </div>
                                  )}
                                </div>
                              </div>
                            </TableCell>
                            <TableCell>
                              <div className="flex flex-wrap gap-2">
                                {model.features.map((feature, featureIndex) => (
                                  <Tooltip key={featureIndex}>
                                    <TooltipTrigger asChild>
                                      <div className="p-2 rounded-md bg-muted hover:bg-muted/80 cursor-help transition-colors">
                                        {
                                          <DynamicIcon
                                            name={
                                              feature.icon as ComponentProps<
                                                typeof DynamicIcon
                                              >["name"]
                                            }
                                            className="w-4 h-4"
                                          />
                                        }
                                      </div>
                                    </TooltipTrigger>
                                    <TooltipContent>
                                      <p>{feature.tooltip}</p>
                                    </TooltipContent>
                                  </Tooltip>
                                ))}
                              </div>
                            </TableCell>
                            <TableCell>
                              {model.speed > 0 && (
                                <SpeedRating rating={model.speed} />
                              )}
                            </TableCell>
                            <TableCell>
                              {model.accuracy > 0 && (
                                <AccuracyRating rating={model.accuracy} />
                              )}
                            </TableCell>
                            <TableCell>
                              <div className="flex flex-col items-center space-y-1">
                                {/* Cloud models show cloud icon or login button */}
                                {isCloudModel && (
                                  <>
                                    {isAuthenticated ? (
                                      <div className="w-8 h-8 rounded-full bg-blue-500/10 flex items-center justify-center">
                                        <Cloud className="w-4 h-4 text-blue-500" />
                                      </div>
                                    ) : (
                                      <button
                                        onClick={() => setShowLoginDialog(true)}
                                        className="w-8 h-8 rounded-full bg-blue-500 hover:bg-blue-600 flex items-center justify-center text-white transition-colors"
                                        title={t(
                                          "settings.aiModels.speech.cloudFormatting.signInTitle",
                                        )}
                                      >
                                        <LogIn className="w-4 h-4" />
                                      </button>
                                    )}
                                  </>
                                )}

                                {isGroqModel && (
                                  <div className="w-8 h-8 rounded-full bg-orange-500/10 flex items-center justify-center">
                                    <Cloud className="w-4 h-4 text-orange-500" />
                                  </div>
                                )}

                                {isAquaModel && (
                                  <div className="w-8 h-8 rounded-full bg-cyan-500/10 flex items-center justify-center">
                                    <Cloud className="w-4 h-4 text-cyan-500" />
                                  </div>
                                )}

                                {/* Local models show download/delete buttons */}
                                {!isCloudModel &&
                                  !skipDownloadActions &&
                                  !isDownloaded &&
                                  !isDownloading && (
                                    <button
                                      onClick={(e) =>
                                        handleDownload(model.id, e)
                                      }
                                      className="w-8 h-8 rounded-full bg-muted hover:bg-muted/80 flex items-center justify-center text-primary-foreground transition-colors"
                                      title={t(
                                        "settings.aiModels.speech.actions.downloadTitle",
                                      )}
                                    >
                                      <Download className="w-4 h-4 text-muted-foreground" />
                                    </button>
                                  )}

                                {!isCloudModel &&
                                  !skipDownloadActions &&
                                  !isDownloaded &&
                                  isDownloading && (
                                    <div className="relative">
                                      <button
                                        type="button"
                                        onClick={(e) =>
                                          handleCancelDownload(model.id, e)
                                        }
                                        className="w-8 h-8 rounded-full bg-orange-500 hover:bg-orange-600 flex items-center justify-center text-white transition-colors"
                                        title={t(
                                          "settings.aiModels.speech.actions.cancelDownloadTitle",
                                        )}
                                        aria-label={t(
                                          "settings.aiModels.speech.actions.cancelDownloadAria",
                                          { modelName: model.name },
                                        )}
                                      >
                                        <Square className="w-4 h-4" />
                                      </button>

                                      {/* Circular Progress Ring */}
                                      {progress && (
                                        <svg
                                          className="absolute inset-0 w-8 h-8 -rotate-90 pointer-events-none"
                                          viewBox="0 0 36 36"
                                        >
                                          <circle
                                            cx="18"
                                            cy="18"
                                            r="15.9155"
                                            fill="none"
                                            stroke="currentColor"
                                            strokeWidth="3"
                                            strokeDasharray="100 100"
                                            className="text-muted-foreground/30"
                                          />
                                          <circle
                                            cx="18"
                                            cy="18"
                                            r="15.9155"
                                            fill="none"
                                            stroke="currentColor"
                                            strokeWidth="3"
                                            strokeDasharray={`${Math.max(0, Math.min(100, progress.progress))} 100`}
                                            strokeLinecap="round"
                                            className="text-white transition-all duration-300"
                                          />
                                        </svg>
                                      )}
                                    </div>
                                  )}

                                {!isCloudModel &&
                                  !skipDownloadActions &&
                                  isDownloaded && (
                                    <button
                                      type="button"
                                      onClick={(e) =>
                                        handleDeleteClick(model.id, e)
                                      }
                                      className="w-8 h-8 rounded-full bg-red-500 hover:bg-red-600 flex items-center justify-center text-white transition-colors"
                                      title={t(
                                        "settings.aiModels.speech.actions.deleteTitle",
                                      )}
                                      aria-label={t(
                                        "settings.aiModels.speech.actions.deleteAria",
                                        { modelName: model.name },
                                      )}
                                    >
                                      <Trash2 className="w-4 h-4" />
                                    </button>
                                  )}

                                <div className="text-xs text-muted-foreground text-center">
                                  {model.sizeFormatted}
                                </div>
                              </div>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </RadioGroup>
              </TooltipProvider>
            </div>
          </div>
        </CardContent>
      </Card>

      <AlertDialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("settings.aiModels.speech.deleteDialog.title")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("settings.aiModels.speech.deleteDialog.description")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={handleDeleteCancel}>
              {t("settings.aiModels.speech.deleteDialog.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDeleteConfirm}
              className="bg-red-500 hover:bg-red-600"
            >
              {t("settings.aiModels.speech.deleteDialog.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={showLoginDialog} onOpenChange={setShowLoginDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {t("settings.aiModels.speech.loginDialog.title")}
            </DialogTitle>
            <DialogDescription>
              {t("settings.aiModels.speech.loginDialog.description")}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <p className="text-sm text-muted-foreground">
              {t("settings.aiModels.speech.loginDialog.browserNotice")}
            </p>
            <div className="flex items-center space-x-2 text-sm">
              <Cloud className="w-4 h-4 text-blue-500" />
              <span>
                {t("settings.aiModels.speech.loginDialog.cloudBenefit")}
              </span>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowLoginDialog(false)}>
              {t("settings.aiModels.speech.loginDialog.cancel")}
            </Button>
            <Button onClick={handleLogin} disabled={loginMutation.isPending}>
              {loginMutation.isPending ? (
                <>
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                  {t("settings.aiModels.speech.loginDialog.openingBrowser")}
                </>
              ) : (
                <>
                  <LogIn className="w-4 h-4 mr-2" />
                  {t("settings.aiModels.speech.loginDialog.signIn")}
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
