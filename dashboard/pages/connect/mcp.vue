<template>
  <CardHeader>
    <CardTitle class="text-center">
      {{
        status === "expired"
          ? $t("mcp.consent.expiredTitle")
          : $t("mcp.consent.title", { client: request?.clientName ?? "…" })
      }}
    </CardTitle>
    <CardDescription v-if="status === 'expired'" class="text-center">
      {{ $t("mcp.consent.expired") }}
    </CardDescription>
    <CardDescription v-else-if="request" class="text-center">
      {{
        $t("mcp.consent.description", {
          client: request.clientName,
          organization: userStore.currentOrganization?.name ?? "",
          email: userStore.user?.email ?? "",
        })
      }}
    </CardDescription>
    <p v-if="status === 'ready' && request" class="text-center text-sm">
      {{ $t("mcp.consent.unverified", { client: request.clientName }) }}
    </p>
  </CardHeader>

  <CardContent v-if="status === 'loading'">
    <Loading />
  </CardContent>

  <CardContent v-else-if="status === 'expired'">
    <Button class="w-full" variant="outline" @click="router.push('/')">
      {{ $t("mcp.consent.goToDashboard") }}
    </Button>
  </CardContent>

  <CardContent v-else-if="request" class="space-y-5">
    <Input
      v-if="organizationOptions.length > 1"
      type="select"
      :label="$t('mcp.consent.organization')"
      :options="organizationOptions"
      :model-value="userStore.activeOrganizationId ?? ''"
      @update:model-value="switchOrganization"
    />

    <ul class="space-y-3 text-sm">
      <li class="flex items-start gap-2">
        <Check class="h-4 w-4 mt-0.5 text-green-600 shrink-0" />
        <span>{{ $t("mcp.consent.canRead") }}</span>
      </li>
      <li v-if="request.requestsWrite">
        <Input v-model="allowWrite" type="switch" :label="$t('mcp.consent.allowWrite')" />
        <p class="mt-1 text-neutral-muted">{{ $t("mcp.consent.allowWriteHint") }}</p>
      </li>
    </ul>

    <i18n-t keypath="mcp.consent.redirectNotice" tag="p" class="rounded-md border p-3 text-sm">
      <template #host>
        <span class="font-medium">{{ request.redirectHost }}</span>
      </template>
    </i18n-t>
    <p v-if="errorMessage" class="text-sm text-destructive" role="alert">{{ errorMessage }}</p>

    <ButtonGroup class="justify-end">
      <Button variant="outline" :loading="answering === 'deny'" @click="answer('deny')">
        {{ $t("mcp.consent.cancel") }}
      </Button>
      <Button :loading="answering === 'approve'" @click="answer('approve')">
        {{ $t("mcp.consent.allow") }}
      </Button>
    </ButtonGroup>
  </CardContent>
</template>

<script setup lang="ts">
import { Check } from "lucide-vue-next";
import { Hay } from "@/utils/api";
import { useAuthStore } from "@/stores/auth";
import { useUserStore } from "@/stores/user";
import type { RouterOutputs } from "@/types/trpc";

// Where an MCP client (Claude, an IDE) sends a person to approve its
// connection: /v1/oauth/authorize redirects here with ?request=<token>.
// Public so the auth middleware doesn't bounce it; signed-out visitors are
// sent to login with a return path back to this exact link.
definePageMeta({
  layout: "auth",
  public: true,
});

const { t } = useI18n();
useHead({ title: () => t("mcp.consent.pageTitle") });

const router = useRouter();
const route = useRoute();
const authStore = useAuthStore();
const userStore = useUserStore();

const status = ref<"loading" | "ready" | "expired">("loading");
const request = ref<RouterOutputs["mcpConnections"]["consentRequest"] | null>(null);
const allowWrite = ref(false);
const answering = ref<"approve" | "deny" | null>(null);
const errorMessage = ref("");

const requestToken = computed(() => String(route.query.request ?? ""));
const organizationOptions = computed(() =>
  userStore.organizations.map((organization) => ({
    label: organization.name,
    value: organization.id,
  })),
);

const switchOrganization = async (value: string | number | boolean) => {
  const organizationId = String(value);
  if (organizationId && organizationId !== userStore.activeOrganizationId) {
    await userStore.switchOrganization(organizationId);
  }
};

/** The client's own callback: a web page, a local port, or an app link. Never script. */
const leaveTo = (redirectUrl: string) => {
  const { protocol } = new URL(redirectUrl);
  if (["javascript:", "data:", "vbscript:", "file:", "blob:"].includes(protocol)) {
    throw new Error("Refused redirect");
  }
  window.location.href = redirectUrl;
};

const answer = async (choice: "approve" | "deny") => {
  answering.value = choice;
  errorMessage.value = "";
  try {
    const { redirectUrl } =
      choice === "approve"
        ? await Hay.mcpConnections.approve.mutate({
            request: requestToken.value,
            allowWrite: allowWrite.value,
          })
        : await Hay.mcpConnections.deny.mutate({ request: requestToken.value });
    leaveTo(redirectUrl);
  } catch (error) {
    console.error("Failed to answer the connection request:", error);
    errorMessage.value = t("mcp.consent.failed");
    answering.value = null;
  }
};

onMounted(async () => {
  if (!requestToken.value) {
    status.value = "expired";
    return;
  }
  if (!authStore.isAuthenticated) {
    router.push({ path: "/login", query: { redirect: route.fullPath } });
    return;
  }
  try {
    request.value = await Hay.mcpConnections.consentRequest.query({ request: requestToken.value });
    status.value = "ready";
  } catch {
    status.value = "expired";
  }
});
</script>
