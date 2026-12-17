<template>
  <NuxtLayout name="auth">
    <div class="space-y-6">
      <!-- Invitation Context Banner -->
      <Alert v-if="invitationContext" variant="info">
        <AlertTitle>
          Create your account to join {{ invitationContext.organization.name }} as
          {{ invitationContext.role }}.
        </AlertTitle>
        <AlertDescription>
          <div v-if="invitationContext.invitedBy" class="text-sm">
            Invited by {{ invitationContext.invitedBy.name }}
            <span class="text-neutral-muted">({{ invitationContext.invitedBy.email }})</span>
          </div>
          <p v-if="invitationContext.message" class="text-sm italic mt-2">
            "{{ invitationContext.message }}"
          </p>
        </AlertDescription>
      </Alert>

      <!-- Header -->
      <div class="text-center">
        <CardTitle class="text-2xl"> {{ $t("signup.title") }} </CardTitle>
        <CardDescription class="mt-2">
          {{ invitationContext ? $t("signup.descriptionInvitation") : $t("signup.description") }}
        </CardDescription>
      </div>

      <!-- Social Signup -->
      <!-- <div class="space-y-3">
        <SocialButton
          provider="google"
          action="signup"
          :loading="socialLoading.google"
          @click="handleSocialSignup"
        />
        <SocialButton
          provider="github"
          action="signup"
          :loading="socialLoading.github"
          @click="handleSocialSignup"
        />
        <SocialButton
          provider="microsoft"
          action="signup"
          :loading="socialLoading.microsoft"
          @click="handleSocialSignup"
        />
      </div> -->

      <!-- Divider -->
      <!-- <div class="relative">
        <div class="absolute inset-0 flex items-center">
          <span class="w-full border-t" />
        </div>
        <div class="relative flex justify-center text-xs uppercase">
          <span class="bg-white px-2 text-neutral-muted"> Or create account with email </span>
        </div>
      </div> -->

      <!-- Public signup closed on this server (no invitation) -->
      <div v-if="signupClosed" class="space-y-4" role="status">
        <Alert variant="info">
          <AlertTitle>{{ $t("signup.closed.title") }}</AlertTitle>
          <AlertDescription>
            {{
              signupUrl ? $t("signup.closed.descriptionWithUrl") : $t("signup.errors.signupClosed")
            }}
          </AlertDescription>
        </Alert>
        <Button v-if="signupUrl" class="w-full" :href="signupUrl">
          {{ $t("signup.closed.createAccount") }}
        </Button>
        <Button
          class="w-full"
          :variant="signupUrl ? 'outline' : 'default'"
          @click="router.push({ path: '/login', query: loginQuery })"
        >
          {{ $t("signup.signIn") }}
        </Button>
      </div>

      <!-- Account created: the email must be verified before signing in -->
      <div
        v-else-if="signupComplete"
        class="p-4 rounded-md bg-green-50 border border-green-200 space-y-3"
        role="status"
      >
        <template v-if="emailVerificationRequired">
          <p class="text-sm text-green-800 font-medium">{{ $t("signup.checkInboxTitle") }}</p>
          <p class="text-sm text-green-700">
            {{ $t("signup.checkInboxDescription", { email: form.email }) }}
          </p>
        </template>
        <p v-else class="text-sm text-green-800 font-medium">{{ $t("signup.accountReady") }}</p>
        <Button class="w-full" @click="router.push({ path: '/login', query: loginQuery })">
          {{ $t("signup.signIn") }}
        </Button>
      </div>

      <!-- Signup Form -->
      <form v-else class="space-y-4" @submit.prevent="handleSubmit">
        <!-- Organization Name - Hidden when accepting invitation -->
        <div v-if="!invitationContext" class="space-y-2">
          <Input
            id="organizationName"
            v-model="form.organizationName"
            :label="$t('signup.orgNameLabel')"
            type="text"
            :placeholder="$t('signup.orgNamePlaceholder')"
            required
            :class="errors.organizationName ? 'border-red-500' : ''"
            @blur="() => nextTick(() => validateField('organizationName'))"
          />
          <p v-if="errors.organizationName" class="text-sm text-red-600">
            {{ errors.organizationName }}
          </p>
          <p v-else class="text-sm text-neutral-muted">{{ $t("signup.orgNameHelper") }}</p>
        </div>

        <!-- Admin Email -->
        <div class="space-y-2">
          <Input
            id="email"
            v-model="form.email"
            :label="invitationContext ? $t('signup.emailLabelInvitation') : $t('signup.emailLabel')"
            type="email"
            :placeholder="$t('signup.emailPlaceholder')"
            required
            :readonly="!!invitationContext"
            :class="errors.email ? 'border-red-500' : ''"
            @blur="() => nextTick(() => validateField('email'))"
          />
          <p v-if="errors.email" class="text-sm text-red-600">
            {{ errors.email }}
          </p>
          <p v-else-if="!invitationContext" class="text-sm text-neutral-muted">
            {{ $t("signup.emailHelper") }}
          </p>
        </div>

        <!-- Admin Full Name -->
        <div class="space-y-2">
          <Input
            id="fullName"
            v-model="form.fullName"
            :label="$t('signup.nameLabel')"
            type="text"
            :placeholder="$t('signup.namePlaceholder')"
            required
            :class="errors.fullName ? 'border-red-500' : ''"
            @blur="() => nextTick(() => validateField('fullName'))"
          />
          <p v-if="errors.fullName" class="text-sm text-red-600">
            {{ errors.fullName }}
          </p>
        </div>

        <!-- Password -->
        <div class="space-y-2">
          <Input
            id="password"
            v-model="form.password"
            :label="$t('signup.passwordLabel')"
            type="password"
            :placeholder="$t('signup.passwordPlaceholder')"
            required
            :class="errors.password ? 'border-red-500' : ''"
            @blur="() => nextTick(() => validateField('password'))"
          />
          <p v-if="errors.password" class="text-sm text-red-600">
            {{ errors.password }}
          </p>
        </div>

        <!-- Password Strength Indicator -->
        <PasswordStrength :password="form.password" />

        <!-- Confirm Password -->
        <div class="space-y-2">
          <Input
            id="confirmPassword"
            v-model="form.confirmPassword"
            :label="$t('signup.confirmPasswordLabel')"
            type="password"
            :placeholder="$t('signup.confirmPasswordPlaceholder')"
            required
            :class="errors.confirmPassword ? 'border-red-500' : ''"
            @blur="() => nextTick(() => validateField('confirmPassword'))"
          />
          <p v-if="errors.confirmPassword" class="text-sm text-red-600">
            {{ errors.confirmPassword }}
          </p>
        </div>

        <!-- Terms and Privacy Agreement -->
        <div class="space-y-3">
          <Input id="terms" v-model="form.acceptTerms" type="checkbox" class="mt-0.5 self-start">
            <span class="text-sm text-gray-700 cursor-pointer leading-5">
              {{ $t("signup.termsAgree") }}
              <NuxtLink
                :to="termsUrl($i18n.locale)"
                target="_blank"
                class="text-primary hover:text-primary/80 font-medium"
              >
                {{ $t("signup.termsOfService") }}
              </NuxtLink>
              {{ $t("signup.and") }}
              <NuxtLink
                :to="privacyPolicyUrl($i18n.locale)"
                target="_blank"
                class="text-primary hover:text-primary/80 font-medium"
              >
                {{ $t("signup.privacyPolicy") }}
              </NuxtLink>
            </span>
          </Input>

          <Input
            id="marketing"
            v-model="form.acceptMarketing"
            type="checkbox"
            class="mt-0.5 self-start"
          >
            <span class="text-sm text-gray-700 cursor-pointer leading-5">
              {{ $t("signup.marketingConsent") }}
              <span class="text-neutral-muted">{{ $t("signup.optional") }}</span>
            </span>
          </Input>
        </div>

        <!-- Submit Button -->
        <Button
          type="submit"
          size="lg"
          class="w-full"
          :loading="authStore.isLoading"
          :disabled="!isFormValid"
        >
          {{ $t("signup.submit") }}
        </Button>

        <!-- Error Message -->
        <div v-if="error" class="p-3 rounded-md bg-red-50 border border-red-200">
          <p class="text-sm text-red-800">
            {{ error }}
          </p>
        </div>
      </form>

      <!-- Login link -->
      <div class="text-center">
        <p class="text-sm text-neutral-muted">
          {{ $t("signup.hasAccount") }}
          <NuxtLink to="/login" class="font-medium text-primary hover:text-primary/80">
            {{ $t("signup.signIn") }}
          </NuxtLink>
        </p>
      </div>
    </div>
  </NuxtLayout>
</template>

<script setup lang="ts">
import { safeInternalPath } from "@/utils/safe-internal-path";
import { nextTick } from "vue";
import { validateEmail, validatePassword } from "@/lib/utils";
import { useAuthStore } from "@/stores/auth";
import { Hay } from "@/utils/api";

definePageMeta({
  layout: false,
  public: true,
});

// i18n
const { t } = useI18n();

// Navigation
const router = useRouter();
const route = useRoute();

// Auth composable - wrapped to handle SSR
const authStore = useAuthStore();

// Get redirect URL from query params
const redirectUrl = computed(() => safeInternalPath(route.query.redirect));
const loginQuery = computed(() =>
  redirectUrl.value === "/" ? {} : { redirect: redirectUrl.value },
);
const signupComplete = ref(false);
const emailVerificationRequired = ref(true);

// Invitation context
interface InvitationContext {
  email: string;
  role: string;
  organization: {
    name: string;
  };
  invitedBy?: {
    name: string;
    email: string;
  };
  message?: string;
}

const invitationContext = ref<InvitationContext | null>(null);

// Extract token from redirect URL
const extractTokenFromRedirect = (redirectUrl: string): string | null => {
  try {
    const url = new URL(redirectUrl, window.location.origin);
    return url.searchParams.get("token");
  } catch {
    return null;
  }
};

// Load invitation context if present
const loadInvitationContext = async () => {
  const token = extractTokenFromRedirect(redirectUrl.value);
  if (!token) return;

  try {
    const invitation = await Hay.invitations.getInvitationByToken.mutate({ token });
    invitationContext.value = {
      email: invitation.email,
      role: invitation.role,
      organization: {
        name: invitation.organization.name,
      },
      invitedBy: invitation.invitedBy || undefined,
      message: invitation.message,
    };

    // Pre-fill email if we have invitation context
    form.email = invitation.email;
  } catch (err) {
    console.error("Failed to load invitation context:", err);
  }
};

// Public signup closed (ALLOW_SIGNUP=false) and no invitation: say so up front
// instead of after the form is submitted.
const signupClosed = ref(false);
const signupUrl = ref<string | null>(null);
const loadSignupStatus = async () => {
  if (invitationContext.value) return;
  try {
    const status = await Hay.auth.signupStatus.query();
    if (!status.open && status.signupUrl) {
      // Hosted Hay: accounts are created by the hay.chat onboarding. Pass the
      // page the visitor was heading to, so they come back to it afterwards.
      const target = new URL(status.signupUrl);
      const next = redirectUrl.value;
      if (next !== "/") {
        target.searchParams.set("return_to", next);
      }
      window.location.replace(target.toString());
      return;
    }
    signupClosed.value = !status.open;
    signupUrl.value = status.signupUrl;
  } catch (err) {
    // The register call still enforces it; keep the form.
    console.error("Failed to load signup status:", err);
  }
};

// Redirect to home if already logged in
onMounted(async () => {
  if (authStore.isAuthenticated) {
    router.push(redirectUrl.value);
  } else {
    await loadInvitationContext();
    await loadSignupStatus();
  }
});

// Form state
const form = reactive({
  organizationName: "",
  email: "",
  fullName: "",
  password: "",
  confirmPassword: "",
  acceptTerms: false,
  acceptMarketing: false,
});

const errors = reactive({
  organizationName: "",
  email: "",
  fullName: "",
  password: "",
  confirmPassword: "",
});

const error = ref("");

const _socialLoading = reactive({
  google: false,
  github: false,
  microsoft: false,
});

const passwordValidation = computed(() => validatePassword(form.password));

const isFormValid = computed(() => {
  // Organization name not required when accepting invitation
  const orgNameValid = invitationContext.value ? true : !!form.organizationName;

  return (
    orgNameValid &&
    form.email &&
    form.fullName &&
    form.password &&
    form.confirmPassword &&
    form.acceptTerms &&
    validateEmail(form.email) &&
    passwordValidation.value.isValid &&
    form.password === form.confirmPassword &&
    !Object.values(errors).some((error) => error)
  );
});

// Methods
const validateField = (field: keyof typeof errors) => {
  switch (field) {
    case "organizationName":
      if (!form.organizationName) {
        errors.organizationName = t("signup.errors.orgNameRequired");
      } else if (form.organizationName.length < 2) {
        errors.organizationName = t("signup.errors.orgNameMinLength");
      } else {
        errors.organizationName = "";
      }
      break;

    case "email":
      if (!form.email) {
        errors.email = t("signup.errors.emailRequired");
      } else if (!validateEmail(form.email)) {
        errors.email = t("signup.errors.emailInvalid");
      } else {
        errors.email = "";
      }
      break;

    case "fullName":
      if (!form.fullName) {
        errors.fullName = t("signup.errors.nameRequired");
      } else if (form.fullName.length < 2) {
        errors.fullName = t("signup.errors.nameMinLength");
      } else {
        errors.fullName = "";
      }
      break;

    case "password":
      if (!form.password) {
        errors.password = t("signup.errors.passwordRequired");
      } else if (!passwordValidation.value.isValid) {
        errors.password = t("signup.errors.passwordRequirements");
      } else {
        errors.password = "";
      }
      // Re-validate confirm password if it's been filled
      if (form.confirmPassword) {
        validateField("confirmPassword");
      }
      break;

    case "confirmPassword":
      if (!form.confirmPassword) {
        errors.confirmPassword = t("signup.errors.confirmRequired");
      } else if (form.password !== form.confirmPassword) {
        errors.confirmPassword = t("signup.errors.passwordMismatch");
      } else {
        errors.confirmPassword = "";
      }
      break;
  }
};

const handleSubmit = async () => {
  // Clear organization name error if invitation context exists
  if (invitationContext.value) {
    errors.organizationName = "";
  }

  // Validate all fields
  Object.keys(errors).forEach((field) => {
    // Skip organization name validation if we have invitation context
    if (field === "organizationName" && invitationContext.value) {
      return;
    }
    validateField(field as keyof typeof errors);
  });

  if (!form.acceptTerms) {
    error.value = t("signup.errors.termsRequired");
    return;
  }

  if (!isFormValid.value) {
    return;
  }

  error.value = "";

  try {
    const result = await authStore.signup({
      // Don't create an organization if accepting an invitation
      organizationName: invitationContext.value ? "" : form.organizationName,
      email: form.email,
      fullName: form.fullName,
      password: form.password,
      acceptTerms: form.acceptTerms,
      acceptMarketing: form.acceptMarketing,
    });

    // No session yet: the user signs in after verifying their email.
    emailVerificationRequired.value = result.emailVerificationRequired;
    signupComplete.value = true;
  } catch (err) {
    // Handle different types of registration errors
    const errorMessage = err instanceof Error ? err.message : String(err);
    if (errorMessage.includes("Sign-up is closed")) {
      error.value = t("signup.errors.signupClosed");
    } else if (errorMessage.includes("Password")) {
      error.value = t("signup.errors.weakPassword");
    } else {
      error.value = t("signup.errors.generic");
    }
    console.error("Signup error:", err);
  }
};

// SEO
useHead({
  title: t("signup.pageTitle"),
  meta: [{ name: "description", content: t("signup.pageDescription") }],
});
</script>
