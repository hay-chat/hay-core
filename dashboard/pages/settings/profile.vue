<template>
  <Page
    :title="$t('profile.title')"
    :description="$t('profile.description')"
    width="max"
    :disabled="isLoadingProfile"
  >
    <!-- Profile Picture -->
    <Card>
      <CardHeader>
        <CardTitle>{{ $t("profile.profilePicture") }}</CardTitle>
        <CardDescription>{{ $t("profile.profilePictureDescription") }}</CardDescription>
      </CardHeader>
      <CardContent class="space-y-4">
        <!-- Avatar Preview -->
        <div class="flex items-start gap-6">
          <Avatar
            :name="currentUser?.firstName || currentUser?.lastName || currentUser?.email || 'User'"
            :url="avatarUpload.preview.value || currentUser?.avatarUrl"
            size="2xl"
          />
          <div class="flex flex-col gap-2">
            <Button
              variant="outline"
              size="sm"
              :disabled="avatarUpload.isUploading.value"
              @click="triggerFileInput"
            >
              <Save class="h-4 w-4 me-2" />
              {{ $t("profile.changePhoto") }}
            </Button>
            <Button
              v-if="avatarUpload.preview.value || currentUser?.avatarUrl"
              variant="outline"
              size="sm"
              :disabled="avatarUpload.isUploading.value"
              @click="removeAvatar"
            >
              <Trash2 class="h-4 w-4 me-2" />
              {{ $t("profile.removePhoto") }}
            </Button>
          </div>
        </div>

        <!-- File Input (hidden) -->
        <input
          ref="fileInputRef"
          type="file"
          accept="image/jpeg,image/png,image/webp,image/gif"
          class="hidden"
          @change="handleAvatarSelect"
        />

        <p class="text-sm text-neutral-muted">
          {{ $t("profile.photoRecommended") }}
        </p>
        <p v-if="avatarUpload.error.value" class="text-sm text-destructive">
          {{ avatarUpload.error.value }}
        </p>
        <p v-if="avatarUpload.isUploading.value" class="text-sm text-blue-600">
          {{ $t("profile.uploadingAvatar") }}
        </p>
      </CardContent>
    </Card>

    <!-- Profile Information -->
    <Card>
      <CardHeader>
        <CardTitle>{{ $t("profile.profileInformation") }}</CardTitle>
        <CardDescription>{{ $t("profile.profileInformationDescription") }}</CardDescription>
      </CardHeader>
      <CardContent class="space-y-4">
        <div class="grid gap-4 md:grid-cols-2">
          <Input
            id="firstName"
            v-model="profileForm.firstName"
            :label="$t('profile.firstName')"
            :placeholder="$t('profile.firstNamePlaceholder')"
          />

          <Input
            id="lastName"
            v-model="profileForm.lastName"
            :label="$t('profile.lastName')"
            :placeholder="$t('profile.lastNamePlaceholder')"
          />
        </div>
        <Button :loading="isSavingProfile" :disabled="!hasProfileChanges" @click="saveProfile">
          <Save class="h-4 w-4 me-2" />
          {{ $t("profile.saveChanges") }}
        </Button>
      </CardContent>
    </Card>

    <!-- Language -->
    <Card>
      <CardHeader>
        <CardTitle>{{ $t("profile.language.title") }}</CardTitle>
        <CardDescription>{{ $t("profile.language.description") }}</CardDescription>
      </CardHeader>
      <CardContent>
        <div class="grid gap-4 md:grid-cols-2">
          <Input
            id="interfaceLanguage"
            :model-value="interfaceLanguage"
            type="select"
            :label="$t('profile.language.interfaceLanguage')"
            :options="interfaceLanguageOptions"
            :hint="$t('profile.language.interfaceLanguageHelper')"
            @update:model-value="setInterfaceLanguage"
          />
          <LanguageSelect
            :model-value="currentUser?.translationLanguage ?? null"
            :label="$t('profile.language.translationLanguage')"
            :helper-text="$t('profile.language.translationLanguageHelper')"
            allow-none
            :none-label="$t('profile.language.dontTranslate')"
            @update:model-value="setTranslationLanguage"
          />
        </div>
      </CardContent>
    </Card>

    <!-- Email Management -->
    <Card>
      <CardHeader>
        <CardTitle>{{ $t("profile.emailAddress") }}</CardTitle>
        <CardDescription>
          {{ $t("profile.emailDescription") }}
        </CardDescription>
      </CardHeader>
      <CardContent class="space-y-4">
        <div class="flex items-center space-x-2 rtl:space-x-reverse">
          <Input
            id="currentEmail"
            :value="currentUser?.email"
            :label="$t('profile.currentEmail')"
            disabled
            class="flex-1"
          />
          <Badge variant="secondary" class="mt-6">{{ $t("profile.verified") }}</Badge>
        </div>

        <!-- Pending Email -->
        <div v-if="currentUser?.pendingEmail" class="space-y-2">
          <div class="flex items-center space-x-2 rtl:space-x-reverse">
            <Input
              id="pendingEmail"
              :value="currentUser?.pendingEmail"
              :label="$t('profile.pendingEmailLabel')"
              disabled
              class="flex-1"
            />
            <Badge variant="destructive" class="mt-6">{{ $t("profile.pending") }}</Badge>
          </div>
          <div class="flex items-center space-x-2 rtl:space-x-reverse">
            <Button
              variant="outline"
              size="sm"
              :loading="resendingEmail"
              @click="resendVerificationEmail"
            >
              <Mail class="h-4 w-4 me-2" />
              {{ $t("profile.resendVerification") }}
            </Button>
            <Button variant="outline" size="sm" @click="cancelEmailChange">{{
              $t("profile.cancelChange")
            }}</Button>
          </div>
          <p class="text-sm text-neutral-muted">
            {{ $t("profile.pendingEmailHelp") }}
          </p>
        </div>

        <div v-if="!currentUser?.pendingEmail">
          <Input
            id="newEmail"
            v-model="emailForm.newEmail"
            type="email"
            :label="$t('profile.newEmailAddress')"
            :placeholder="$t('profile.newEmailPlaceholder')"
            :error="emailError"
            @input="validateEmail"
          />
        </div>

        <Alert
          v-if="emailForm.newEmail && !emailError && !currentUser?.pendingEmail"
          variant="default"
        >
          <AlertTitle>{{ $t("profile.verificationRequired") }}</AlertTitle>
          <AlertDescription>
            {{ $t("profile.verificationRequiredDescription") }}
          </AlertDescription>
        </Alert>

        <Button
          v-if="!currentUser?.pendingEmail"
          :loading="isChangingEmail"
          :disabled="
            !emailForm.newEmail || !!emailError || emailForm.newEmail === currentUser?.email
          "
          @click="initiateEmailChange"
        >
          <Mail class="h-4 w-4 me-2" />
          {{ $t("profile.changeEmail") }}
        </Button>
      </CardContent>
    </Card>

    <!-- Password Management -->
    <Card>
      <CardHeader>
        <CardTitle>{{ $t("profile.changePassword") }}</CardTitle>
        <CardDescription>{{ $t("profile.changePasswordDescription") }}</CardDescription>
      </CardHeader>
      <CardContent class="space-y-4">
        <Input
          id="currentPassword"
          v-model="passwordForm.currentPassword"
          type="password"
          :label="$t('profile.currentPassword')"
          :placeholder="$t('profile.currentPasswordPlaceholder')"
          autocomplete="current-password"
        />

        <Input
          id="newPassword"
          v-model="passwordForm.newPassword"
          type="password"
          :label="$t('profile.newPassword')"
          :placeholder="$t('profile.newPasswordPlaceholder')"
          autocomplete="new-password"
        />

        <PasswordStrength v-if="passwordForm.newPassword" :password="passwordForm.newPassword" />

        <Input
          id="confirmPassword"
          v-model="passwordForm.confirmPassword"
          type="password"
          :label="$t('profile.confirmNewPassword')"
          :placeholder="$t('profile.confirmNewPasswordPlaceholder')"
          autocomplete="new-password"
          :error="
            passwordForm.confirmPassword &&
            passwordForm.newPassword !== passwordForm.confirmPassword
              ? $t('profile.passwordsDoNotMatch')
              : undefined
          "
        />

        <Alert variant="info" :icon="Shield">
          <AlertTitle>{{ $t("profile.passwordRequirementsTitle") }}</AlertTitle>
          <AlertDescription>
            {{ $t("profile.passwordRequirementsDescription") }}
          </AlertDescription>
        </Alert>

        <Button
          :loading="isChangingPassword"
          :disabled="!canChangePassword"
          @click="changePassword"
        >
          <Lock class="h-4 w-4 me-2" />
          {{ $t("profile.updatePassword") }}
        </Button>
      </CardContent>
    </Card>

    <!-- Recent Security Activity -->
    <MfaSettingsCard />
    <SecurityKeysCard />

    <Card>
      <CardHeader>
        <CardTitle>{{ $t("profile.activeSessions") }}</CardTitle>
        <CardDescription>{{ $t("profile.activeSessionsDescription") }}</CardDescription>
      </CardHeader>
      <CardContent class="space-y-3">
        <div
          v-if="!loadingSessions && sessions.length === 0"
          class="text-center py-8 text-neutral-muted"
        >
          {{ $t("profile.noActiveSessions") }}
        </div>
        <div
          v-for="session in sessions"
          :key="session.id"
          class="flex items-center justify-between gap-3 p-3 border rounded-lg"
        >
          <div class="min-w-0">
            <div class="font-medium truncate">
              {{ describeDevice(session.userAgent) }}
              <Badge v-if="session.current" variant="success" class="ms-2">
                {{ $t("profile.thisDevice") }}
              </Badge>
            </div>
            <div class="text-sm text-neutral-muted">
              {{ $t("profile.sessionLastActive", { date: formatDate(session.lastActivity) }) }}
              <span v-if="session.ipAddress"> • {{ session.ipAddress }}</span>
            </div>
          </div>
          <Button
            v-if="!session.current"
            variant="outline"
            size="sm"
            :loading="revokingSessionId === session.id"
            @click="revokeSession(session.id)"
          >
            {{ $t("profile.sessionSignOut") }}
          </Button>
        </div>
        <Button
          v-if="sessions.some((session) => !session.current)"
          variant="outline"
          :loading="revokingOthers"
          @click="revokeAllOtherSessions"
        >
          {{ $t("profile.sessionSignOutOthers") }}
        </Button>
      </CardContent>
    </Card>

    <Card>
      <CardHeader>
        <CardTitle>{{ $t("profile.recentSecurityActivity") }}</CardTitle>
        <CardDescription>{{ $t("profile.recentSecurityActivityDescription") }}</CardDescription>
      </CardHeader>
      <CardContent>
        <div v-if="loadingEvents" class="text-center py-8 text-neutral-muted">
          {{ $t("profile.loadingSecurityEvents") }}
        </div>
        <div v-else-if="securityEvents.length === 0" class="text-center py-8 text-neutral-muted">
          {{ $t("profile.noSecurityEvents") }}
        </div>
        <div v-else class="space-y-3">
          <div
            v-for="event in securityEvents"
            :key="event.id"
            class="flex items-start space-x-3 p-3 border rounded-lg rtl:space-x-reverse"
          >
            <component
              :is="getEventIcon(event.action)"
              :class="['h-4 w-4 mt-0.5', getEventColor(event.action)]"
            />
            <div class="flex-1">
              <div class="font-medium">
                {{ formatEventAction(event.action) }}
              </div>
              <div class="text-sm text-neutral-muted">
                {{ formatDate(event.createdAt) }}
                <span v-if="event.ipAddress"> • {{ event.ipAddress }}</span>
              </div>
            </div>
            <Badge :variant="event.status === 'success' ? 'success' : 'destructive'">
              {{ event.status }}
            </Badge>
          </div>
        </div>
      </CardContent>
    </Card>

    <!-- Re-authentication Modal -->
    <ReauthModal v-model:open="showReauthModal" @confirmed="handleReauthConfirmed" />
    <!-- Push alerts on this device -->
    <Card>
      <CardHeader>
        <CardTitle>{{ $t("profile.notifications.title") }}</CardTitle>
        <CardDescription>{{ $t("profile.notifications.description") }}</CardDescription>
      </CardHeader>
      <CardContent>
        <PushAlertsToggle variant="full" />
      </CardContent>
    </Card>
  </Page>
</template>

<script setup lang="ts">
import { logger } from "@/utils/logger";
import { Save, Mail, Lock, Shield, Key, UserX, Trash2 } from "lucide-vue-next";
import type { LucideIcon } from "lucide-vue-next";
import type { RouterInputs, RouterOutputs } from "@/types/trpc";
import { Hay } from "@/utils/api";

type SecurityEvent = RouterOutputs["auth"]["getRecentSecurityEvents"][number];
type ProfileInput = RouterInputs["auth"]["updateProfile"];
type InterfaceLanguage = NonNullable<ProfileInput["interfaceLanguage"]>;
import { useToast } from "@/composables/useToast";
import { useUserStore } from "@/stores/user";
import { validateEmail as validateEmailUtil, validatePassword } from "@/lib/utils";
import { useFileUpload } from "@/composables/useFileUpload";
import PasswordStrength from "@/components/auth/PasswordStrength.vue";
import ReauthModal from "@/components/auth/ReauthModal.vue";
import MfaSettingsCard from "@/components/auth/MfaSettingsCard.vue";
import SecurityKeysCard from "@/components/auth/SecurityKeysCard.vue";
import Avatar from "@/components/ui/Avatar.vue";

const { t, locale, locales } = useI18n();
const toast = useToast();
const userStore = useUserStore();
const { applyInterfaceLanguage } = useLocale();
const { formatDateTime } = useOrgDateTime();
const currentUser = computed(() => userStore.user);

// Avatar upload
const avatarUpload = useFileUpload({
  accept: "image/*",
  maxSizeMB: 2,
});

const fileInputRef = ref<HTMLInputElement | null>(null);

// Profile form
const isLoadingProfile = ref(true);
const profileForm = reactive({
  firstName: "",
  lastName: "",
});

const originalProfile = reactive({
  firstName: "",
  lastName: "",
});

const hasProfileChanges = computed(() => {
  return (
    profileForm.firstName !== originalProfile.firstName ||
    profileForm.lastName !== originalProfile.lastName
  );
});

// Email form
const emailForm = reactive({
  newEmail: "",
});

const emailError = ref("");
const resendingEmail = ref(false);

const validateEmail = () => {
  if (!emailForm.newEmail) {
    emailError.value = "";
    return;
  }

  if (!validateEmailUtil(emailForm.newEmail)) {
    emailError.value = t("profile.invalidEmail");
    return;
  }

  emailError.value = "";
};

// Password form
const passwordForm = reactive({
  currentPassword: "",
  newPassword: "",
  confirmPassword: "",
});

const canChangePassword = computed(() => {
  const passwordValidation = validatePassword(passwordForm.newPassword);
  return (
    passwordForm.currentPassword &&
    passwordForm.newPassword &&
    passwordForm.confirmPassword &&
    passwordForm.newPassword === passwordForm.confirmPassword &&
    passwordValidation.isValid
  );
});

// Security events
const securityEvents = ref<SecurityEvent[]>([]);
const loadingEvents = ref(false);

// Re-authentication
const showReauthModal = ref(false);
const pendingAction = ref<"email" | null>(null);

// Loading states
const isSavingProfile = ref(false);
const isChangingEmail = ref(false);
const isChangingPassword = ref(false);

// Refresh user data from server
const refreshUserData = async () => {
  try {
    const userData = await Hay.auth.me.query();
    // Convert date strings to Date objects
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
    console.error("Failed to refresh user data:", error);
  }
};

// Avatar upload functions
const triggerFileInput = () => {
  fileInputRef.value?.click();
};

const handleAvatarSelect = async (event: Event) => {
  avatarUpload.error.value = null;
  const target = event.target as HTMLInputElement;
  const file = target.files?.[0];

  if (!file) return;

  // Validate size
  if (file.size > 2 * 1024 * 1024) {
    avatarUpload.error.value = "File too large (max 2MB)";
    return;
  }

  try {
    avatarUpload.isUploading.value = true;

    // Read file as base64
    const reader = new FileReader();
    const base64Promise = new Promise<string>((resolve, reject) => {
      reader.onload = (e) => {
        const result = e.target?.result as string;
        resolve(result);
      };
      reader.onerror = () => reject(new Error("Failed to read file"));
      reader.readAsDataURL(file);
    });

    const base64 = await base64Promise;

    // Upload avatar immediately
    await Hay.auth.uploadAvatar.mutate({
      avatar: base64,
    });

    // Reload user data to get the new avatar URL
    await refreshUserData();

    toast.success(t("profile.profileUploaded"));

    // Clear the file input so the same file can be selected again if needed
    target.value = "";
  } catch (error) {
    console.error("Failed to upload avatar:", error);
    toast.error(t("profile.profileUploadFailed"));
    avatarUpload.error.value = t("profile.profileUploadFailed");
  } finally {
    avatarUpload.isUploading.value = false;
  }
};

const removeAvatar = async () => {
  try {
    await Hay.auth.deleteAvatar.mutate();
    toast.success(t("profile.profileRemoved"));
    avatarUpload.reset();

    // Reload user data to clear the avatar URL
    await refreshUserData();
  } catch (error) {
    console.error("Failed to remove avatar:", error);
    toast.error(t("profile.profileRemoveFailed"));
  }
};

// Load user data
onMounted(async () => {
  // Refresh user data from server to get latest info including pendingEmail
  try {
    await refreshUserData();

    if (currentUser.value) {
      profileForm.firstName = currentUser.value.firstName || "";
      profileForm.lastName = currentUser.value.lastName || "";
      originalProfile.firstName = currentUser.value.firstName || "";
      originalProfile.lastName = currentUser.value.lastName || "";
    }
  } finally {
    isLoadingProfile.value = false;
  }

  await Promise.all([loadSecurityEvents(), loadSessions()]);
});

// Language preferences save as soon as they change.
const interfaceLanguageOptions = computed(() =>
  locales.value.map((entry) =>
    typeof entry === "string"
      ? { label: entry, value: entry }
      : { label: entry.name ?? entry.code, value: entry.code },
  ),
);
const interfaceLanguage = computed(
  () => currentUser.value?.interfaceLanguage ?? (locale.value as string),
);

const saveLanguages = async (
  input: Pick<ProfileInput, "interfaceLanguage" | "translationLanguage">,
) => {
  try {
    await Hay.auth.updateProfile.mutate(input);
    if (userStore.user) Object.assign(userStore.user, input);
    toast.success(t("profile.language.saved"));
    return true;
  } catch (error) {
    console.error("Failed to save language preferences:", error);
    toast.error(t("profile.language.saveFailed"));
    return false;
  }
};

const setInterfaceLanguage = async (value: string | number | boolean) => {
  const code = interfaceLanguageOptions.value.find((option) => option.value === value)?.value;
  if (!code || code === currentUser.value?.interfaceLanguage) return;
  if (await saveLanguages({ interfaceLanguage: code as InterfaceLanguage })) {
    await applyInterfaceLanguage(code);
  }
};

const setTranslationLanguage = (code: string | null) => {
  if (code === (currentUser.value?.translationLanguage ?? null)) return;
  // LanguageSelect only offers known codes; the server validates them again.
  saveLanguages({ translationLanguage: code as ProfileInput["translationLanguage"] });
};

// Save profile changes
const saveProfile = async () => {
  try {
    isSavingProfile.value = true;
    const response = await Hay.auth.updateProfile.mutate({
      firstName: profileForm.firstName || undefined,
      lastName: profileForm.lastName || undefined,
    });

    if (response.success && response.user) {
      // Update user in store (convert serialized date strings to Date objects)
      const { lastSeenAt, ...rest } = response.user;
      userStore.setUser({
        ...rest,
        lastSeenAt: lastSeenAt ? new Date(lastSeenAt) : undefined,
      });
      originalProfile.firstName = profileForm.firstName;
      originalProfile.lastName = profileForm.lastName;

      toast.success(t("profile.profileUpdated"));
    }
  } catch (error: unknown) {
    console.error("Failed to update profile:", error);
    toast.error(error instanceof Error ? error.message : t("profile.profileUpdateFailed"));
  } finally {
    isSavingProfile.value = false;
  }
};

// Email change flow
const initiateEmailChange = () => {
  pendingAction.value = "email";
  showReauthModal.value = true;
};

const handleReauthConfirmed = async (password: string) => {
  if (pendingAction.value === "email") {
    await executeEmailChange(password);
  }
  pendingAction.value = null;
};

const executeEmailChange = async (password: string) => {
  try {
    isChangingEmail.value = true;
    const response = await Hay.auth.updateEmail.mutate({
      newEmail: emailForm.newEmail,
      currentPassword: password,
    });

    logger.debug("Email change response:", response);

    if (response.success) {
      logger.debug("Email change successful, pending email:", response.pendingEmail);

      // Update user in store with pending email
      if (currentUser.value) {
        const updatedUser = {
          ...currentUser.value,
          pendingEmail: response.pendingEmail,
        };
        logger.debug("Updating user in store:", updatedUser);
        userStore.setUser(updatedUser);
        logger.debug("User store updated, currentUser now:", currentUser.value);
      }
      emailForm.newEmail = "";

      toast.success(response.message || t("profile.verificationEmailSent"));
    }
  } catch (error: unknown) {
    console.error("Failed to update email:", error);
    toast.error(error instanceof Error ? error.message : t("profile.verificationEmailFailed"));
  } finally {
    isChangingEmail.value = false;
  }
};

// Cancel email change
const cancelEmailChange = async () => {
  try {
    const response = await Hay.auth.cancelEmailChange.mutate();

    if (response.success) {
      // Update user in store to remove pending email
      if (currentUser.value) {
        userStore.setUser({
          ...currentUser.value,
          pendingEmail: undefined,
        });
      }

      toast.success(t("profile.emailChangeCancelled"));
    }
  } catch (error: unknown) {
    console.error("Failed to cancel email change:", error);
    toast.error(error instanceof Error ? error.message : t("profile.emailChangeCancelFailed"));
  }
};

// Resend email verification
const resendVerificationEmail = async () => {
  resendingEmail.value = true;
  try {
    const response = await Hay.auth.resendEmailChangeVerification.mutate();

    if (response.success) {
      toast.success(t("profile.verificationResent"));
    }
  } catch (error: unknown) {
    console.error("Failed to resend verification email:", error);
    toast.error(error instanceof Error ? error.message : t("profile.verificationResendFailed"));
  } finally {
    resendingEmail.value = false;
  }
};

// Password change
const changePassword = async () => {
  if (!canChangePassword.value) return;

  try {
    isChangingPassword.value = true;
    await Hay.auth.changePassword.mutate({
      currentPassword: passwordForm.currentPassword,
      newPassword: passwordForm.newPassword,
    });

    // Reset form
    passwordForm.currentPassword = "";
    passwordForm.newPassword = "";
    passwordForm.confirmPassword = "";

    toast.success(t("profile.passwordChanged"));

    // Reload security events
    await loadSecurityEvents();
  } catch (error: unknown) {
    console.error("Failed to change password:", error);
    toast.error(error instanceof Error ? error.message : t("profile.passwordChangeFailed"));
  } finally {
    isChangingPassword.value = false;
  }
};

// Active sessions
type ActiveSession = RouterOutputs["auth"]["listSessions"][number];
const sessions = ref<ActiveSession[]>([]);
const loadingSessions = ref(true);
const revokingSessionId = ref<string | null>(null);
const revokingOthers = ref(false);

const loadSessions = async () => {
  loadingSessions.value = true;
  try {
    sessions.value = await Hay.auth.listSessions.query();
  } catch (error) {
    console.error("Failed to load sessions:", error);
  } finally {
    loadingSessions.value = false;
  }
};

const describeDevice = (userAgent: string | null): string => {
  if (!userAgent) return t("profile.unknownDevice");
  const browser = /Edg\//.test(userAgent)
    ? "Edge"
    : /Firefox\//.test(userAgent)
      ? "Firefox"
      : /Chrome\//.test(userAgent)
        ? "Chrome"
        : /Safari\//.test(userAgent)
          ? "Safari"
          : null;
  const system = /iPhone|iPad/.test(userAgent)
    ? "iOS"
    : /Android/.test(userAgent)
      ? "Android"
      : /Mac OS X/.test(userAgent)
        ? "macOS"
        : /Windows/.test(userAgent)
          ? "Windows"
          : /Linux/.test(userAgent)
            ? "Linux"
            : null;
  return [browser, system].filter(Boolean).join(" · ") || userAgent.slice(0, 60);
};

const revokeSession = async (sessionId: string) => {
  revokingSessionId.value = sessionId;
  try {
    await Hay.auth.revokeSession.mutate({ sessionId });
    toast.success(t("profile.sessionRevoked"));
    await loadSessions();
  } catch (error) {
    console.error("Failed to revoke session:", error);
    toast.error(t("profile.sessionRevokeFailed"));
  } finally {
    revokingSessionId.value = null;
  }
};

const revokeAllOtherSessions = async () => {
  revokingOthers.value = true;
  try {
    await Hay.auth.revokeAllOtherSessions.mutate();
    toast.success(t("profile.sessionsRevoked"));
    await loadSessions();
  } catch (error) {
    console.error("Failed to revoke sessions:", error);
    toast.error(t("profile.sessionRevokeFailed"));
  } finally {
    revokingOthers.value = false;
  }
};

// Security events
const loadSecurityEvents = async () => {
  loadingEvents.value = true;
  try {
    const events = await Hay.auth.getRecentSecurityEvents.query({ limit: 5 });
    securityEvents.value = events;
  } catch (error) {
    console.error("Failed to load security events:", error);
  } finally {
    loadingEvents.value = false;
  }
};

const getEventIcon = (action: string) => {
  const icons: Record<string, LucideIcon> = {
    "email.change": Mail,
    "password.change": Lock,
    "user.login": Key,
    "apikey.create": Key,
    "apikey.revoke": UserX,
  };
  return icons[action] || Shield;
};

const getEventColor = (action: string) => {
  const colors: Record<string, string> = {
    "email.change": "text-blue-600",
    "password.change": "text-green-600",
    "user.login": "text-purple-600",
    "apikey.create": "text-orange-600",
    "apikey.revoke": "text-red-600",
  };
  return colors[action] || "text-neutral-muted";
};

const formatEventAction = (action: string) => {
  const labels: Record<string, string> = {
    "profile.update": t("profile.eventProfileUpdate"),
    "email.change": t("profile.eventEmailChange"),
    "password.change": t("profile.eventPasswordChange"),
    "user.login": t("profile.eventUserLogin"),
    "apikey.create": t("profile.eventApiKeyCreate"),
    "apikey.revoke": t("profile.eventApiKeyRevoke"),
  };
  return labels[action] || action;
};

const formatDate = (date: string | Date) => formatDateTime(date);

// Set page meta
definePageMeta({
  layout: "default",
  // middleware: 'auth',
});

// Head management
useHead({
  title: t("profile.headTitle"),
  meta: [
    {
      name: "description",
      content: t("profile.headDescription"),
    },
  ],
});
</script>
