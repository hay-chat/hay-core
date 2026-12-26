<template>
  <CardHeader>
    <div class="flex justify-center mb-4">
      <div class="w-16 h-16 rounded-full flex items-center justify-center" :class="statusColor">
        <component :is="statusIcon" class="h-8 w-8 text-white" />
      </div>
    </div>
    <CardTitle class="text-center">{{ title }}</CardTitle>
    <CardDescription class="text-center">{{ description }}</CardDescription>
  </CardHeader>

  <CardContent class="space-y-4">
    <!-- Loading State -->
    <div v-if="isVerifying" class="py-8">
      <Loading label="Verifying your email address..." />
    </div>

    <!-- Success State -->
    <div v-else-if="verificationStatus === 'success'" class="text-center space-y-4">
      <Alert variant="default" class="border-green-200 bg-green-50">
        <AlertDescription class="text-green-800">
          Your email address has been successfully verified!
        </AlertDescription>
      </Alert>

      <p class="text-sm text-neutral-muted">
        You can now use this email address to log in to your account.
      </p>

      <div class="flex flex-col gap-2 pt-4">
        <Button class="w-full" @click="goToProfile"> Go to Profile </Button>
        <Button variant="outline" class="w-full" @click="goToLogin"> Go to Login </Button>
      </div>
    </div>

    <!-- Error State -->
    <div v-else-if="verificationStatus === 'error'" class="text-center space-y-4">
      <Alert variant="destructive">
        <AlertDescription>
          {{ errorMessage }}
        </AlertDescription>
      </Alert>

      <p class="text-sm text-neutral-muted">
        {{ errorHint }}
      </p>

      <div class="flex flex-col gap-2 pt-4">
        <Button class="w-full" @click="goToProfile"> Go to Profile </Button>
        <Button v-if="token" variant="outline" class="w-full" @click="retry"> Try Again </Button>
      </div>
    </div>

    <!-- Confirmation: only a submit verifies, because mail scanners open every link -->
    <form v-else-if="token" class="space-y-4" @submit.prevent="verifyEmail">
      <Input
        v-if="needsPassword"
        v-model="password"
        type="password"
        label="Password"
        autocomplete="current-password"
        required
      />
      <Button type="submit" class="w-full"> Verify this email address </Button>
    </form>

    <!-- No Token State -->
    <div v-else class="text-center space-y-4">
      <Alert variant="destructive">
        <AlertDescription>
          No verification token provided. Please check your email for the verification link.
        </AlertDescription>
      </Alert>

      <Button class="w-full" @click="goToProfile"> Go to Profile </Button>
    </div>
  </CardContent>

  <CardFooter class="flex justify-center">
    <p class="text-xs text-neutral-muted">
      Need help? <a href="/support" class="text-primary hover:underline">Contact Support</a>
    </p>
  </CardFooter>
</template>

<script setup lang="ts">
import { CheckCircle, XCircle, Mail } from "lucide-vue-next";
import { Hay } from "@/utils/api";
import { useToast } from "@/composables/useToast";
import { useUserStore } from "@/stores/user";

const route = useRoute();
const router = useRouter();
const toast = useToast();
const userStore = useUserStore();

// Extract token from URL
const token = useUrlToken();

// State
// Signup links ask for the password chosen at signup; email-change links do not.
const needsPassword = ref(route.query.type === "signup");
const password = ref("");
const isVerifying = ref(false);
const verificationStatus = ref<"pending" | "success" | "error">("pending");
const errorMessage = ref("");
const errorHint = ref("");

// Computed properties
const title = computed(() => {
  if (isVerifying.value) return "Verifying Email";
  if (verificationStatus.value === "success") return "Email Verified!";
  if (verificationStatus.value === "error") return "Verification Failed";
  return "Email Verification";
});

const description = computed(() => {
  if (isVerifying.value) return "Please wait while we verify your email address...";
  if (verificationStatus.value === "success") return "Your email has been successfully verified";
  if (verificationStatus.value === "error") return "We couldn't verify your email address";
  return needsPassword.value
    ? "Enter the password you chose when you signed up"
    : "Confirm your email change";
});

const statusIcon = computed(() => {
  if (verificationStatus.value === "success") return CheckCircle;
  if (verificationStatus.value === "error" || !token.value) return XCircle;
  return Mail;
});

const statusColor = computed(() => {
  if (verificationStatus.value === "success") return "bg-green-500";
  if (verificationStatus.value === "error" || !token.value) return "bg-red-500";
  return "bg-blue-500";
});

const verifyEmail = async () => {
  if (!token.value) return;

  isVerifying.value = true;
  verificationStatus.value = "pending";

  try {
    let response: { success: boolean; message?: string; email?: string };

    if (needsPassword.value) {
      response = await Hay.auth.verifyEmail.mutate({
        token: token.value,
        password: password.value,
      });
    } else {
      try {
        response = await Hay.auth.verifyEmailChange.mutate({ token: token.value });
      } catch (changeError) {
        const changeErrorMessage = changeError instanceof Error ? changeError.message : "";
        if (!changeErrorMessage.includes("pending email change")) throw changeError;
        // A signup link without its type: ask for the password.
        needsPassword.value = true;
        return;
      }
    }

    if (response.success) {
      verificationStatus.value = "success";
      toast.success(response.message || "Email verified successfully!");

      // Refresh user data
      try {
        const userData = await Hay.auth.me.query();
        const userDataWithDates = {
          ...userData,
          lastSeenAt: userData.lastSeenAt ? new Date(userData.lastSeenAt) : undefined,
          lastLoginAt: userData.lastLoginAt ? new Date(userData.lastLoginAt) : undefined,
          organizations: userData.organizations?.map((org) => ({
            ...org,
            joinedAt: org.joinedAt ? new Date(org.joinedAt) : undefined,
            lastAccessedAt: org.lastAccessedAt ? new Date(org.lastAccessedAt) : undefined,
          })),
        };
        userStore.setUser(userDataWithDates);
      } catch (error) {
        console.error("Failed to refresh user data after verification:", error);
      }
    }
  } catch (error) {
    console.error("Email verification failed:", error);
    verificationStatus.value = "error";
    const message = error instanceof Error ? error.message : "";
    errorMessage.value = message || "Failed to verify email address";

    // Provide helpful hints based on error
    if (message.includes("expired")) {
      errorHint.value =
        "The verification link has expired. Please request a new verification email.";
    } else if (message.includes("Invalid")) {
      errorHint.value =
        "The verification link is invalid. Please check your email or request a new verification link.";
    } else {
      errorHint.value = "Please try again or contact support if the problem persists.";
    }
  } finally {
    isVerifying.value = false;
  }
};

const retry = () => {
  verificationStatus.value = "pending";
};

const goToProfile = () => {
  router.push("/settings/profile");
};

const goToLogin = () => {
  router.push("/login");
};

// Set page meta
definePageMeta({
  layout: "auth",
  public: true, // No auth required - users might be logged out when clicking the verification link
});

// Head management
useHead({
  title: "Verify Email - Hay.chat",
  meta: [
    {
      name: "description",
      content: "Verify your new email address",
    },
  ],
});
</script>
