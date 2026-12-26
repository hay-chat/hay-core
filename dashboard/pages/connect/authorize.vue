<template>
  <CardHeader>
    <div class="flex justify-center mb-4">
      <div
        class="w-16 h-16 rounded-full flex items-center justify-center"
        :class="status === 'error' ? 'bg-red-500' : 'bg-blue-500'"
      >
        <Loader2 v-if="status === 'loading'" class="h-8 w-8 text-white animate-spin" />
        <Link2 v-else-if="status === 'ready'" class="h-8 w-8 text-white" />
        <XCircle v-else class="h-8 w-8 text-white" />
      </div>
    </div>
    <CardTitle class="text-center">
      {{ status === "error" ? "Connection failed" : "Connect your account" }}
    </CardTitle>
    <CardDescription class="text-center">{{ message }}</CardDescription>
  </CardHeader>

  <CardContent v-if="status === 'error'">
    <Button class="w-full" @click="router.push('/')">Go to dashboard</Button>
  </CardContent>

  <CardContent v-else-if="status === 'ready'" class="space-y-5">
    <p class="rounded-md border p-3 text-sm">
      <span class="font-medium">{{ destinationHost }}</span> will get access to your Hay.chat
      account <span class="font-medium">{{ userStore.user?.email }}</span>. Only continue if you
      started this connection yourself.
    </p>
    <ButtonGroup class="justify-end">
      <Button variant="outline" @click="router.push('/')">Cancel</Button>
      <Button :loading="allowing" @click="allow">Allow</Button>
    </ButtonGroup>
  </CardContent>
</template>

<script setup lang="ts">
import { Link2, Loader2, XCircle } from "lucide-vue-next";
import { Hay } from "@/utils/api";
import { useAuthStore } from "@/stores/auth";
import { useUserStore } from "@/stores/user";

// Public so the auth middleware doesn't bounce it; we gate on the store below so
// we can send unauthenticated merchants to login with a return path back here.
definePageMeta({
  layout: "auth",
  public: true,
});

useHead({ title: "Connect to Hay.chat" });

const router = useRouter();
const route = useRoute();
const authStore = useAuthStore();

const userStore = useUserStore();

const status = ref<"loading" | "ready" | "error">("loading");
const message = ref("Please wait while we check this connection request.");
const destinationHost = ref("");
const allowing = ref(false);

const redirectUri = route.query.redirect_uri as string | undefined;
const state = route.query.state as string | undefined;

const fail = (reason: string) => {
  status.value = "error";
  message.value = reason;
};

const allow = async () => {
  if (!redirectUri) return;
  allowing.value = true;
  try {
    // Server validates redirect_uri against the allowlist and returns the
    // code-bearing redirect URL; we never see or build the code ourselves.
    const { redirectUrl } = await Hay.auth.generateConnectAuthCode.mutate({
      redirectUri,
      state,
    });
    window.location.href = redirectUrl;
  } catch (err: unknown) {
    fail(
      err instanceof Error ? err.message : "We couldn't complete the connection. Please try again.",
    );
  }
};

onMounted(() => {
  if (!redirectUri) {
    fail("This connection link is missing a redirect target.");
    return;
  }

  // Not signed in → send to login, then return to this exact authorize URL.
  if (!authStore.isAuthenticated) {
    router.push(`/login?redirect=${encodeURIComponent(route.fullPath)}`);
    return;
  }

  try {
    destinationHost.value = new URL(redirectUri).host;
  } catch {
    // Reported below: there is no host to show.
  }
  if (!destinationHost.value) {
    fail("This connection link has an invalid redirect target.");
    return;
  }

  message.value = "An application is asking to connect to Hay.chat.";
  status.value = "ready";
});
</script>
