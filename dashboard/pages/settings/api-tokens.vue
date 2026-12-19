<template>
  <Page :title="$t('apiTokens.title')" :description="$t('apiTokens.description')">
    <SettingsTabs />
    <template #header>
      <Button variant="default" size="sm" @click="openCreateDialog">
        <Plus class="h-4 w-4 me-2" />
        {{ $t("apiTokens.createToken") }}
      </Button>
    </template>

    <!-- External connect flow (e.g. WordPress plugin "Connect with Hay.chat" button) -->
    <Card v-if="connectRequest" class="mb-6 border-primary">
      <CardHeader>
        <CardTitle>{{
          $t("apiTokens.connect.title", { platform: connectRequest.platformLabel })
        }}</CardTitle>
        <CardDescription>
          {{
            $t("apiTokens.connect.description", {
              site: connectRequest.siteName || connectRequest.siteHost,
              organization: userStore.activeOrganization?.name ?? "",
            })
          }}
        </CardDescription>
      </CardHeader>
      <CardContent class="flex flex-wrap items-center gap-3">
        <Button @click="completeConnect">
          <Link2 class="h-4 w-4 me-2" />
          {{ $t("apiTokens.connect.confirm", { site: connectRequest.siteHost }) }}
        </Button>
        <span class="text-sm text-neutral-muted">
          {{ $t("apiTokens.connect.switchHint") }}
        </span>
      </CardContent>
    </Card>

    <!-- Connection details (for embedding Hay elsewhere, e.g. the Shopify widget) -->
    <Card class="mb-6">
      <CardHeader>
        <CardTitle>{{ $t("apiTokens.connectionDetails") }}</CardTitle>
        <CardDescription>{{ $t("apiTokens.connectionDetailsDescription") }}</CardDescription>
      </CardHeader>
      <CardContent class="space-y-4">
        <div>
          <Label>{{ $t("apiTokens.serverUrl") }}</Label>
          <div class="relative mt-1">
            <Input :value="serverUrl" readonly class="font-mono pe-24" @click="selectOnClick" />
            <Button
              variant="ghost"
              size="sm"
              class="absolute end-1 top-1"
              @click="copyValue(serverUrl, 'serverUrl')"
            >
              <Copy class="h-4 w-4 me-1" />
              {{ copiedKey === "serverUrl" ? $t("apiTokens.copied") : $t("apiTokens.copy") }}
            </Button>
          </div>
        </div>
        <div>
          <Label>{{ $t("apiTokens.organizationId") }}</Label>
          <div class="relative mt-1">
            <Input
              :value="organizationId"
              readonly
              class="font-mono pe-24"
              @click="selectOnClick"
            />
            <Button
              variant="ghost"
              size="sm"
              class="absolute end-1 top-1"
              @click="copyValue(organizationId, 'organizationId')"
            >
              <Copy class="h-4 w-4 me-1" />
              {{ copiedKey === "organizationId" ? $t("apiTokens.copied") : $t("apiTokens.copy") }}
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>

    <!-- Tokens List -->
    <Card>
      <CardHeader>
        <CardTitle>{{ $t("apiTokens.apiTokens") }}</CardTitle>
        <CardDescription>
          {{ $t("apiTokens.apiTokensDescription") }}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <!-- Empty State -->
        <div
          v-if="!loading && tokens.length === 0"
          class="text-center py-12 border-2 border-dashed border-muted rounded-lg"
        >
          <Key class="h-12 w-12 text-neutral-muted mx-auto mb-4" />
          <h3 class="text-lg font-medium mb-2">{{ $t("apiTokens.noTokensTitle") }}</h3>
          <p class="text-sm text-neutral-muted mb-4">
            {{ $t("apiTokens.noTokensDescription") }}
          </p>
          <Button @click="openCreateDialog">
            <Plus class="h-4 w-4 me-2" />
            {{ $t("apiTokens.createToken") }}
          </Button>
        </div>

        <!-- Tokens Table -->
        <div v-else class="space-y-3">
          <div
            v-for="token in tokens"
            :key="token.id"
            class="flex items-center justify-between p-4 border rounded-lg hover:bg-background-secondary transition-colors"
          >
            <div class="flex-1">
              <div class="flex items-center gap-3 mb-2">
                <h4 class="font-medium">{{ token.name }}</h4>
                <Badge :variant="token.isActive ? 'success' : 'secondary'">
                  {{ token.isActive ? $t("apiTokens.active") : $t("apiTokens.inactive") }}
                </Badge>
                <Badge v-if="isExpired(token)" variant="destructive">{{
                  $t("apiTokens.expired")
                }}</Badge>
              </div>

              <div
                class="font-mono text-xs bg-background-tertiary px-3 py-1.5 rounded inline-block mb-2"
              >
                {{ token.maskedKey }}
              </div>

              <div class="flex items-center gap-4 text-sm text-neutral-muted">
                <span>{{ $t("apiTokens.created", { date: formatDate(token.createdAt) }) }}</span>
                <span v-if="token.lastUsedAt">{{
                  $t("apiTokens.lastUsed", { date: formatDate(token.lastUsedAt) })
                }}</span>
                <span v-else>{{ $t("apiTokens.neverUsed") }}</span>
                <span v-if="token.expiresAt">{{
                  $t("apiTokens.expires", { date: formatDate(token.expiresAt) })
                }}</span>
              </div>

              <!-- Scopes -->
              <div v-if="token.scopes && token.scopes.length > 0" class="mt-2 flex flex-wrap gap-1">
                <Badge
                  v-for="scope in token.scopes.slice(0, 5)"
                  :key="scope"
                  variant="outline"
                  class="text-xs"
                >
                  {{ scope }}
                </Badge>
                <Badge v-if="token.scopes.length > 5" variant="outline" class="text-xs">
                  {{ $t("apiTokens.moreScopes", { count: token.scopes.length - 5 }) }}
                </Badge>
              </div>
            </div>

            <!-- Actions -->
            <div class="flex items-center gap-2">
              <Button
                variant="ghost"
                size="sm"
                :tooltip="$t('common.edit')"
                @click="openEditDialog(token)"
              >
                <Edit class="h-4 w-4" />
              </Button>
              <Button
                v-if="token.isActive"
                variant="ghost"
                size="sm"
                :tooltip="$t('apiTokens.revoke')"
                @click="revokeToken(token.id)"
              >
                <Ban class="h-4 w-4" />
              </Button>
              <Button
                variant="ghost"
                size="sm"
                :tooltip="$t('common.delete')"
                @click="deleteToken(token.id)"
              >
                <Trash2 class="h-4 w-4 text-destructive" />
              </Button>
            </div>
          </div>
        </div>
      </CardContent>
    </Card>

    <!-- Create Token Dialog -->
    <Dialog v-model:open="createDialogOpen">
      <DialogContent class="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{{ $t("apiTokens.createDialogTitle") }}</DialogTitle>
          <DialogDescription>
            {{ $t("apiTokens.createDialogDescription") }}
          </DialogDescription>
        </DialogHeader>

        <div class="space-y-4">
          <!-- Token Name -->
          <div>
            <Label for="token-name">{{ $t("apiTokens.tokenName") }}</Label>
            <Input
              id="token-name"
              v-model="newToken.name"
              :placeholder="$t('apiTokens.tokenNamePlaceholder')"
              class="mt-1"
            />
          </div>

          <!-- Expiration Date (Optional) -->
          <div>
            <Label for="token-expiry">{{ $t("apiTokens.expirationDate") }}</Label>
            <Input id="token-expiry" v-model="newToken.expiresAt" type="date" class="mt-1" />
            <p class="text-xs text-neutral-muted mt-1">{{ $t("apiTokens.noExpiration") }}</p>
          </div>

          <!-- Scopes -->
          <div>
            <Label>{{ $t("apiTokens.scopes") }}</Label>
            <p class="text-xs text-neutral-muted mb-3">
              {{ $t("apiTokens.scopesDescription") }}
            </p>

            <div class="space-y-4">
              <div v-for="(scopes, group) in scopeGroups" :key="group" class="space-y-2">
                <h4 class="font-medium text-sm">{{ group }}</h4>
                <div class="grid grid-cols-2 gap-2 ps-4">
                  <label
                    v-for="scope in scopes"
                    :key="scope.value"
                    class="flex items-center space-x-2 cursor-pointer rtl:space-x-reverse"
                  >
                    <Checkbox
                      :id="`scope-${scope.value}`"
                      :checked="newToken.scopes.includes(scope.value)"
                      @update:checked="toggleScope(scope.value)"
                    />
                    <span class="text-sm">{{ scope.label }}</span>
                  </label>
                </div>
              </div>
            </div>
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" @click="createDialogOpen = false">{{
            $t("apiTokens.cancel")
          }}</Button>
          <Button :loading="creating" :disabled="!newToken.name || creating" @click="createToken">
            {{ $t("apiTokens.generateToken") }}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <!-- Show Token Dialog (Once) -->
    <Dialog v-model:open="showTokenDialogOpen">
      <DialogContent class="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{{ $t("apiTokens.yourApiToken") }}</DialogTitle>
          <DialogDescription>
            {{ $t("apiTokens.copyTokenWarning") }}
          </DialogDescription>
        </DialogHeader>

        <div class="space-y-4">
          <Alert variant="warning">
            <AlertTriangle class="h-4 w-4" />
            <AlertTitle>{{ $t("apiTokens.importantWarning") }}</AlertTitle>
            <AlertDescription>
              {{ $t("apiTokens.importantWarningDescription") }}
            </AlertDescription>
          </Alert>

          <div class="relative">
            <Input
              ref="tokenInput"
              :value="createdToken"
              readonly
              class="font-mono pe-20"
              @click="selectToken"
            />
            <Button variant="ghost" size="sm" class="absolute end-1 top-1" @click="copyToken">
              <Copy class="h-4 w-4" />
              {{ copied ? $t("apiTokens.copied") : $t("apiTokens.copy") }}
            </Button>
          </div>

          <div v-if="createdTokenScopes.length > 0" class="space-y-2">
            <Label>{{ $t("apiTokens.tokenScopes") }}</Label>
            <div class="flex flex-wrap gap-1">
              <Badge v-for="scope in createdTokenScopes" :key="scope" variant="outline">
                {{ scope }}
              </Badge>
            </div>
          </div>
        </div>

        <DialogFooter>
          <Button @click="closeTokenDialog">{{ $t("apiTokens.done") }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <!-- Edit Token Dialog -->
    <Dialog v-model:open="editDialogOpen">
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{{ $t("apiTokens.editDialogTitle") }}</DialogTitle>
          <DialogDescription>{{ $t("apiTokens.editDialogDescription") }}</DialogDescription>
        </DialogHeader>

        <div class="space-y-4">
          <div>
            <Label for="edit-token-name">{{ $t("apiTokens.tokenNameLabel") }}</Label>
            <Input
              id="edit-token-name"
              v-model="editingToken.name"
              :placeholder="$t('apiTokens.tokenNameEditPlaceholder')"
              class="mt-1"
            />
          </div>

          <!-- Scopes -->
          <div>
            <Label>{{ $t("apiTokens.scopes") }}</Label>
            <div class="space-y-4 mt-2">
              <div v-for="(scopes, group) in scopeGroups" :key="group" class="space-y-2">
                <h4 class="font-medium text-sm">{{ group }}</h4>
                <div class="grid grid-cols-2 gap-2 ps-4">
                  <label
                    v-for="scope in scopes"
                    :key="scope.value"
                    class="flex items-center space-x-2 cursor-pointer rtl:space-x-reverse"
                  >
                    <Checkbox
                      :id="`edit-scope-${scope.value}`"
                      :checked="editingToken.scopes?.includes(scope.value)"
                      @update:checked="toggleEditScope(scope.value)"
                    />
                    <span class="text-sm">{{ scope.label }}</span>
                  </label>
                </div>
              </div>
            </div>
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" @click="editDialogOpen = false">{{
            $t("apiTokens.cancel")
          }}</Button>
          <Button :loading="updating" @click="updateToken">{{
            $t("apiTokens.saveChanges")
          }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </Page>
</template>

<script setup lang="ts">
import { Plus, Key, Edit, Trash2, Ban, Copy, AlertTriangle, Link2 } from "lucide-vue-next";
import type { RouterInputs, RouterOutputs } from "@/types/trpc";
import { Hay } from "@/utils/api";
import { parseConnectReturnUrl } from "@/utils/connect-request";
import { useUserStore } from "@/stores/user";

type ApiToken = RouterOutputs["apiTokens"]["list"][number];
type EditingToken = Pick<ApiToken, "id" | "name" | "scopes">;

const { t } = useI18n();
const { formatDate } = useOrgDateTime();

// State
const loading = ref(false);
const creating = ref(false);
const updating = ref(false);
const tokens = ref<ApiToken[]>([]);
const createDialogOpen = ref(false);
const showTokenDialogOpen = ref(false);
const editDialogOpen = ref(false);
const createdToken = ref("");
const createdTokenScopes = ref<string[]>([]);
const copied = ref(false);
const tokenInput = ref<HTMLInputElement | null>(null);

// Connection details (server URL + organization id) for embedding Hay elsewhere.
const userStore = useUserStore();
const { getApiUrl } = useDomain();
const serverUrl = computed(() => getApiUrl());
const organizationId = computed(() => userStore.activeOrganizationId ?? "");
const copiedKey = ref<string | null>(null);

// External connect flow: a third-party plugin sends the user here with
// ?connect=<platform>&return_url=<url>&state=<opaque>&site_name=&site_url=
// We redirect back to return_url with the organization id + state appended.
const route = useRoute();
const CONNECT_PLATFORMS: Record<string, string> = { wordpress: "WordPress" };

const connectRequest = computed(() => {
  const platform = String(route.query.connect ?? "");
  const returnUrl = String(route.query.return_url ?? "");
  const label = CONNECT_PLATFORMS[platform];
  if (!label || !returnUrl) return null;

  const parsed = parseConnectReturnUrl(returnUrl, String(route.query.site_url ?? ""));
  if (!parsed) return null;

  return {
    platform,
    platformLabel: label,
    returnUrl: parsed,
    state: String(route.query.state ?? ""),
    siteName: String(route.query.site_name ?? ""),
    siteHost: parsed.host,
  };
});

const completeConnect = () => {
  if (!connectRequest.value || !organizationId.value) return;
  const target = new URL(connectRequest.value.returnUrl.toString());
  target.searchParams.set("hay_org_id", organizationId.value);
  if (connectRequest.value.state) target.searchParams.set("state", connectRequest.value.state);
  window.location.assign(target.toString());
};

const selectOnClick = (event: MouseEvent) => {
  (event.target as HTMLInputElement | null)?.select?.();
};

const copyValue = async (text: string, key: string) => {
  try {
    await navigator.clipboard.writeText(text);
    copiedKey.value = key;
    setTimeout(() => {
      if (copiedKey.value === key) copiedKey.value = null;
    }, 2000);
  } catch (error) {
    console.error("Failed to copy value:", error);
  }
};

const newToken = ref({
  name: "",
  scopes: [] as string[],
  expiresAt: "",
});

const editingToken = ref<EditingToken>({
  id: "",
  name: "",
  scopes: [] as string[],
});

// Scope groups for UI
const scopeGroups = {
  "Conversations & Messages": [
    { label: "Read Conversations", value: "conversations:read" },
    { label: "Write Conversations", value: "conversations:write" },
    { label: "Export Conversations", value: "conversations:export" },
    { label: "Read Messages", value: "messages:read" },
    { label: "Write Messages", value: "messages:write" },
  ],
  Customers: [
    { label: "Read Customers", value: "customers:read" },
    { label: "Write Customers", value: "customers:write" },
  ],
  Content: [
    { label: "Read Documents", value: "documents:read" },
    { label: "Write Documents", value: "documents:write" },
    { label: "Read Assistant", value: "assistant:read" },
    { label: "Read Playbooks", value: "playbooks:read" },
  ],
  Analytics: [{ label: "Read Analytics", value: "analytics:read" }],
  "Privacy & DSAR": [
    { label: "Read Privacy Requests", value: "privacy:read" },
    { label: "Write Privacy Requests", value: "privacy:write" },
    { label: "Export User Data", value: "privacy:export" },
    { label: "Delete User Data", value: "privacy:delete" },
  ],
  Settings: [
    { label: "Read Settings", value: "settings:read" },
    { label: "Write Settings", value: "settings:write" },
  ],
  "Full Access": [{ label: "All Permissions", value: "*:*" }],
};

// Methods
const loadTokens = async () => {
  loading.value = true;
  try {
    tokens.value = await Hay.apiTokens.list.query();
  } catch (error) {
    console.error("Failed to load tokens:", error);
  } finally {
    loading.value = false;
  }
};

const openCreateDialog = () => {
  newToken.value = {
    name: "",
    scopes: [],
    expiresAt: "",
  };
  createDialogOpen.value = true;
};

const toggleScope = (scope: string) => {
  const index = newToken.value.scopes.indexOf(scope);
  if (index > -1) {
    newToken.value.scopes.splice(index, 1);
  } else {
    newToken.value.scopes.push(scope);
  }
};

const toggleEditScope = (scope: string) => {
  if (!editingToken.value.scopes) {
    editingToken.value.scopes = [];
  }
  const index = editingToken.value.scopes.indexOf(scope);
  if (index > -1) {
    editingToken.value.scopes.splice(index, 1);
  } else {
    editingToken.value.scopes.push(scope);
  }
};

const createToken = async () => {
  creating.value = true;
  try {
    const result = await Hay.apiTokens.create.mutate({
      name: newToken.value.name,
      scopes: newToken.value.scopes as RouterInputs["apiTokens"]["create"]["scopes"],
      expiresAt: newToken.value.expiresAt ? new Date(newToken.value.expiresAt) : undefined,
    });

    createdToken.value = result.token;
    createdTokenScopes.value = result.scopes;
    createDialogOpen.value = false;
    showTokenDialogOpen.value = true;

    // Reload tokens list
    await loadTokens();
  } catch (error) {
    console.error("Failed to create token:", error);
  } finally {
    creating.value = false;
  }
};

const selectToken = () => {
  tokenInput.value?.select();
};

const copyToken = async () => {
  try {
    await navigator.clipboard.writeText(createdToken.value);
    copied.value = true;
    setTimeout(() => {
      copied.value = false;
    }, 2000);
  } catch (error) {
    console.error("Failed to copy token:", error);
  }
};

const closeTokenDialog = () => {
  showTokenDialogOpen.value = false;
  createdToken.value = "";
  createdTokenScopes.value = [];
  copied.value = false;
};

const openEditDialog = (token: ApiToken) => {
  editingToken.value = {
    id: token.id,
    name: token.name,
    scopes: [...token.scopes],
  };
  editDialogOpen.value = true;
};

const updateToken = async () => {
  updating.value = true;
  try {
    await Hay.apiTokens.update.mutate({
      id: editingToken.value.id,
      name: editingToken.value.name,
      scopes: editingToken.value.scopes as RouterInputs["apiTokens"]["update"]["scopes"],
    });

    editDialogOpen.value = false;
    await loadTokens();
  } catch (error) {
    console.error("Failed to update token:", error);
  } finally {
    updating.value = false;
  }
};

const revokeToken = async (id: string) => {
  if (!confirm(t("apiTokens.revokeConfirm"))) {
    return;
  }

  try {
    await Hay.apiTokens.revoke.mutate({ id });
    await loadTokens();
  } catch (error) {
    console.error("Failed to revoke token:", error);
  }
};

const deleteToken = async (id: string) => {
  if (!confirm(t("apiTokens.deleteConfirm"))) {
    return;
  }

  try {
    await Hay.apiTokens.delete.mutate({ id });
    await loadTokens();
  } catch (error) {
    console.error("Failed to delete token:", error);
  }
};

const isExpired = (token: ApiToken) => {
  if (!token.expiresAt) return false;
  return new Date(token.expiresAt) < new Date();
};

// Lifecycle
onMounted(() => {
  loadTokens();
});

// Page meta
definePageMeta({
  layout: "default",
});

// Head
useHead({
  title: t("apiTokens.headTitle"),
  meta: [
    {
      name: "description",
      content: t("apiTokens.headDescription"),
    },
  ],
});
</script>
