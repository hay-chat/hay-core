<template>
  <Page :title="$t('mcp.title')" :description="$t('mcp.description')">
    <SettingsTabs />

    <Card class="mb-6">
      <CardHeader>
        <CardTitle>{{ $t("mcp.serverTitle") }}</CardTitle>
        <CardDescription>{{ $t("mcp.serverDescription") }}</CardDescription>
      </CardHeader>
      <CardContent class="space-y-4">
        <div>
          <Label>{{ $t("mcp.serverUrl") }}</Label>
          <div class="relative mt-1">
            <Input :value="serverUrl" readonly class="font-mono pe-24" @click="selectOnClick" />
            <Button variant="ghost" size="sm" class="absolute end-1 top-1" @click="copyServerUrl">
              <Copy class="h-4 w-4 me-1" />
              {{ copied ? $t("mcp.copied") : $t("mcp.copy") }}
            </Button>
          </div>
        </div>
        <ol class="list-decimal ps-5 space-y-1 text-sm text-neutral-muted">
          <li>{{ $t("mcp.steps.add") }}</li>
          <li>{{ $t("mcp.steps.signIn") }}</li>
          <li>{{ $t("mcp.steps.ask") }}</li>
        </ol>
      </CardContent>
    </Card>

    <Card>
      <CardHeader>
        <CardTitle>{{ $t("mcp.connectionsTitle") }}</CardTitle>
        <CardDescription>{{ $t("mcp.connectionsDescription") }}</CardDescription>
      </CardHeader>
      <CardContent>
        <Loading v-if="loading" />

        <div
          v-else-if="connections.length === 0"
          class="text-center py-12 border-2 border-dashed border-muted rounded-lg"
        >
          <Plug class="h-12 w-12 text-neutral-muted mx-auto mb-4" />
          <h3 class="text-lg font-medium">{{ $t("mcp.noConnections") }}</h3>
        </div>

        <div v-else class="space-y-3">
          <div
            v-for="connection in connections"
            :key="connection.id"
            class="flex items-center justify-between p-4 border rounded-lg"
          >
            <div>
              <div class="flex items-center gap-2">
                <h4 class="font-medium">{{ connection.clientName }}</h4>
                <Badge variant="outline">{{
                  connection.scopes.includes("hay:write")
                    ? $t("mcp.access.readWrite")
                    : $t("mcp.access.readOnly")
                }}</Badge>
              </div>
              <p class="text-sm text-neutral-muted">
                {{ $t("mcp.connected", { date: formatDate(connection.createdAt) }) }}
                &middot;
                {{
                  connection.lastUsedAt
                    ? $t("mcp.lastUsed", { date: formatDate(connection.lastUsedAt) })
                    : $t("mcp.neverUsed")
                }}
              </p>
            </div>
            <Button
              variant="ghost"
              size="sm"
              :tooltip="$t('mcp.disconnect')"
              :loading="disconnecting === connection.id"
              @click="disconnect(connection)"
            >
              <Trash2 class="h-4 w-4 text-destructive" />
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>
  </Page>
</template>

<script setup lang="ts">
import { Copy, Plug, Trash2 } from "lucide-vue-next";
import { Hay } from "@/utils/api";
import type { RouterOutputs } from "@/types/trpc";

type Connection = RouterOutputs["mcpConnections"]["list"][number];

const { t } = useI18n();
const toast = useToast();
const { formatDate } = useOrgDateTime();

const loading = ref(true);
const serverUrl = ref("");
const connections = ref<Connection[]>([]);
const copied = ref(false);
const disconnecting = ref<string | null>(null);

const selectOnClick = (event: Event) => (event.target as HTMLInputElement).select();

const copyServerUrl = async () => {
  try {
    await navigator.clipboard.writeText(serverUrl.value);
    copied.value = true;
    setTimeout(() => (copied.value = false), 2000);
  } catch (error) {
    console.error("Failed to copy the server URL:", error);
  }
};

const loadData = async () => {
  loading.value = true;
  try {
    const [server, list] = await Promise.all([
      Hay.mcpConnections.serverUrl.query(),
      Hay.mcpConnections.list.query(),
    ]);
    serverUrl.value = server.url;
    connections.value = list;
  } catch (error) {
    console.error("Failed to load MCP connections:", error);
  } finally {
    loading.value = false;
  }
};

const disconnect = async (connection: Connection) => {
  if (!confirm(t("mcp.disconnectConfirm", { name: connection.clientName }))) return;
  disconnecting.value = connection.id;
  try {
    await Hay.mcpConnections.revoke.mutate({ id: connection.id });
    toast.success(t("mcp.disconnected"));
    await loadData();
  } catch (error) {
    console.error("Failed to disconnect:", error);
  } finally {
    disconnecting.value = null;
  }
};

onMounted(loadData);
</script>
