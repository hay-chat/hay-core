<template>
  <div class="min-h-screen flex items-center justify-center bg-neutral-50 p-4">
    <Card class="max-w-lg w-full">
      <CardHeader>
        <div class="flex justify-center mb-4">
          <div
            :class="{
              'bg-blue-100': !error && !success,
              'bg-green-100': success,
              'bg-red-100': error,
            }"
            class="w-16 h-16 rounded-full flex items-center justify-center"
          >
            <Loader2 v-if="loading" class="h-8 w-8 text-blue-600 animate-spin" />
            <CheckCircle v-else-if="success" class="h-8 w-8 text-green-600" />
            <XCircle v-else-if="error" class="h-8 w-8 text-red-600" />
            <Shield v-else class="h-8 w-8 text-blue-600" />
          </div>
        </div>

        <CardTitle class="text-center">{{ title }}</CardTitle>
        <CardDescription class="text-center">{{ description }}</CardDescription>
      </CardHeader>

      <CardContent class="space-y-4">
        <!-- Loading State -->
        <div v-if="loading" class="text-center space-y-2">
          <p class="text-neutral-muted">{{ $t("privacyVerify.processingRequest") }}</p>
          <div class="flex justify-center">
            <div class="w-48 h-2 bg-neutral-200 rounded-full overflow-hidden">
              <div class="h-full bg-blue-600 animate-pulse"></div>
            </div>
          </div>
        </div>

        <!-- Success State -->
        <div v-else-if="success" class="space-y-4">
          <Alert :icon="Mail">
            <AlertTitle>{{ $t("privacyVerify.requestConfirmed") }}</AlertTitle>
            <AlertDescription>{{ successMessage }}</AlertDescription>
          </Alert>

          <div v-if="requestType === 'export'" class="space-y-2">
            <h4 class="font-medium">{{ $t("privacyVerify.whatHappensNext") }}</h4>
            <ul class="list-disc list-inside text-sm text-neutral-muted space-y-1">
              <li>{{ $t("privacyVerify.exportStep1") }}</li>
              <li>{{ $t("privacyVerify.exportStep2") }}</li>
              <li>{{ $t("privacyVerify.exportStep3") }}</li>
            </ul>
          </div>

          <div v-else-if="requestType === 'deletion'" class="space-y-2">
            <Alert variant="destructive">
              <AlertTriangle class="h-4 w-4" />
              <AlertTitle>{{ $t("privacyVerify.deletionInProgress") }}</AlertTitle>
              <AlertDescription>
                {{ $t("privacyVerify.deletionDescription") }}
              </AlertDescription>
            </Alert>
          </div>

          <div class="flex justify-center pt-4">
            <Button @click="goToDashboard">
              <Home class="h-4 w-4 me-2" />
              {{ $t("common.goToDashboard") }}
            </Button>
          </div>
        </div>

        <!-- Error State -->
        <div v-else-if="error" class="space-y-4">
          <Alert variant="destructive">
            <AlertTriangle class="h-4 w-4" />
            <AlertTitle>{{ $t("privacyVerify.verificationFailed") }}</AlertTitle>
            <AlertDescription>{{ errorMessage }}</AlertDescription>
          </Alert>

          <div class="space-y-2">
            <h4 class="font-medium">{{ $t("privacyVerify.commonIssues") }}</h4>
            <ul class="list-disc list-inside text-sm text-neutral-muted space-y-1">
              <li>{{ $t("privacyVerify.linkExpired") }}</li>
              <li>{{ $t("privacyVerify.linkUsed") }}</li>
              <li>{{ $t("privacyVerify.linkInvalid") }}</li>
            </ul>
          </div>

          <div class="flex justify-center space-x-2 pt-4 rtl:space-x-reverse">
            <Button variant="outline" @click="goToDashboard">
              <Home class="h-4 w-4 me-2" />
              {{ $t("common.goToDashboard") }}
            </Button>
            <Button @click="requestNewLink">
              <RefreshCw class="h-4 w-4 me-2" />
              {{ $t("privacyVerify.requestNewLink") }}
            </Button>
          </div>
        </div>

        <!-- Confirmation -->
        <div v-else class="space-y-4 text-center">
          <p class="text-sm">
            {{
              requestType === "deletion"
                ? $t("privacyVerify.confirmDeletionBody")
                : $t("privacyVerify.confirmExportBody")
            }}
          </p>
          <Button
            :variant="requestType === 'deletion' ? 'destructive' : 'default'"
            @click="verifyRequest"
          >
            {{
              requestType === "deletion"
                ? $t("privacyVerify.confirmDeletionAction")
                : $t("privacyVerify.confirmExportAction")
            }}
          </Button>
        </div>
      </CardContent>
    </Card>
  </div>
</template>

<script setup lang="ts">
import { ref, computed } from "vue";
import { useI18n } from "vue-i18n";
import { Hay } from "@/utils/api";
import {
  Shield,
  CheckCircle,
  XCircle,
  Loader2,
  Mail,
  AlertTriangle,
  Home,
  RefreshCw,
} from "lucide-vue-next";

// Mark as public page - accessible without authentication
definePageMeta({
  public: true,
});

const { t } = useI18n();
const route = useRoute();
const router = useRouter();

const token = useUrlToken();
const type = route.query.type;
const requestType = type === "export" || type === "deletion" ? type : null;
const linkIsComplete = Boolean(token.value && requestType);

const loading = ref(false);
const success = ref(false);
const error = ref(!linkIsComplete);
const successMessage = ref("");
const errorMessage = ref(
  linkIsComplete ? "" : "Invalid verification link. Missing token or request type.",
);

const title = computed(() => {
  if (loading.value) return t("privacyVerify.loadingTitle");
  if (success.value) return t("privacyVerify.successTitle");
  if (error.value) return t("privacyVerify.errorTitle");
  return t("privacyVerify.defaultTitle");
});

const description = computed(() => {
  if (loading.value) return t("privacyVerify.loadingDescription");
  if (success.value) {
    if (requestType === "export") {
      return t("privacyVerify.successDescriptionExport");
    } else {
      return t("privacyVerify.successDescriptionDeletion");
    }
  }
  if (error.value) return t("privacyVerify.errorDescription");
  return t("privacyVerify.defaultDescription");
});

// Only ever called from a click: mail scanners open every link in an email.
const verifyRequest = async () => {
  try {
    loading.value = true;

    const confirm =
      requestType === "deletion" ? Hay.privacy.confirmDeletion : Hay.privacy.confirmExport;
    const result = await confirm.mutate({ token: token.value });
    success.value = true;
    successMessage.value = result.message;
  } catch (err: unknown) {
    const apiError = err as {
      data?: { code?: string };
      code?: string;
      message?: string;
      error?: { message?: string };
    };

    // Provide more specific error messages based on error type
    const errorCode = apiError.data?.code || apiError.code;
    const errMessage =
      apiError.message || apiError.error?.message || "Failed to verify your request";

    if (errorCode === "TOO_MANY_REQUESTS" || errMessage.toLowerCase().includes("rate limit")) {
      errorMessage.value =
        "Too many verification attempts. Please wait a few minutes before trying again.";
    } else if (
      errorCode === "SERVICE_UNAVAILABLE" ||
      errMessage.toLowerCase().includes("unavailable")
    ) {
      errorMessage.value =
        "Privacy service is temporarily unavailable. Please try again in a few minutes.";
    } else if (errMessage.toLowerCase().includes("expired")) {
      errorMessage.value =
        "This verification link has expired. Please request a new privacy request from your settings.";
    } else if (
      errMessage.toLowerCase().includes("invalid") ||
      errMessage.toLowerCase().includes("token")
    ) {
      errorMessage.value =
        "Invalid or already used verification link. Please request a new privacy request if needed.";
    } else {
      errorMessage.value = errMessage || "Failed to verify your request. Please try again.";
    }

    error.value = true;
  } finally {
    loading.value = false;
  }
};

const goToDashboard = () => {
  router.push("/");
};

const requestNewLink = () => {
  router.push("/settings/privacy");
};
</script>
