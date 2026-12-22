<template>
  <Page :title="t('page.title')" :description="t('page.description')">
    <!-- Header -->
    <template #header>
      <ButtonGroup>
        <RefreshIndicator :active="refreshing" />
        <Button
          variant="outline"
          size="icon"
          :tooltip="t('actions.createPlaybook')"
          @click="router.push('/playbooks/new')"
        >
          <Plus class="h-4 w-4" />
        </Button>
        <DropdownMenu @update:open="(open: boolean) => open && loadTemplates()">
          <DropdownMenuTrigger as-child>
            <Button variant="outline" :loading="creatingFromTemplate">
              <LayoutTemplate class="h-4 w-4 me-2" />
              {{ t("templates.button") }}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" class="w-80 max-w-[calc(100vw-2rem)]">
            <p v-if="!templates.length" class="px-2 py-1.5 text-sm text-neutral-muted">
              {{ $t("common.loading") }}
            </p>
            <DropdownMenuItem
              v-for="template in templates"
              :key="template.id"
              class="flex-col items-start gap-1 whitespace-normal text-start"
              @click="createFromTemplate(template)"
            >
              <span class="font-medium">{{ template.title }}</span>
              <span class="text-xs text-neutral-muted">{{ template.description }}</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <Button @click="router.push('/playbooks/wizard')">
          <Sparkles class="h-4 w-4 me-2" />
          {{ t("actions.generatePlaybook") }}
        </Button>
      </ButtonGroup>
    </template>

    <!-- Stats Cards -->
    <div class="grid gap-4 md:grid-cols-4">
      <MetricCard
        :title="t('stats.totalPlaybooks')"
        :metric="stats.total"
        :subtitle="t('stats.newThisMonth', { count: stats.newThisMonth })"
        :icon="Book"
      />
      <MetricCard
        :title="t('stats.active')"
        :metric="stats.active"
        :subtitle="
          t('stats.percentOfTotal', {
            percent: stats.total > 0 ? Math.round((stats.active / stats.total) * 100) : 0,
          })
        "
        :icon="Play"
      />
      <MetricCard
        :title="t('stats.totalTriggers')"
        :metric="stats.totalTriggers"
        :subtitle="t('stats.last30Days')"
        :icon="Zap"
      />
    </div>

    <!-- Filters and Search -->
    <div class="flex items-center justify-between">
      <div class="flex items-center space-x-4 rtl:space-x-reverse">
        <div class="relative">
          <Input
            v-model="searchQuery"
            :placeholder="t('filters.searchPlaceholder')"
            class="ps-8 min-w-[300px]"
            :icon-start="Search"
          />
        </div>

        <Input
          v-model="selectedCategory"
          type="select"
          :placeholder="t('filters.allCategories')"
          :options="[
            { label: t('filters.allCategories'), value: '' },
            { label: t('filters.customerSupport'), value: 'customer-support' },
            { label: t('filters.sales'), value: 'sales' },
            { label: t('filters.technical'), value: 'technical' },
            { label: t('filters.custom'), value: 'custom' },
          ]"
        />

        <Input
          v-model="selectedStatus"
          type="select"
          :placeholder="t('filters.allStatus')"
          :options="[
            { label: t('filters.allStatus'), value: '' },
            { label: t('filters.statusActive'), value: 'active' },
            { label: t('filters.statusArchived'), value: 'archived' },
            { label: t('filters.statusDraft'), value: 'draft' },
          ]"
        />
      </div>

      <div class="flex items-center space-x-2 rtl:space-x-reverse">
        <Button
          variant="outline"
          size="sm"
          :tooltip="viewMode === 'table' ? t('actions.showCards') : t('actions.showTable')"
          @click="toggleView"
        >
          <LayoutGrid v-if="viewMode === 'table'" class="h-4 w-4" />
          <List v-else class="h-4 w-4" />
        </Button>
      </div>
    </div>

    <!-- Loading State -->
    <div v-if="loading" class="space-y-4">
      <div v-for="i in 5" :key="i" class="animate-pulse">
        <Card>
          <CardHeader>
            <div class="h-4 bg-gray-200 rounded w-1/3" />
            <div class="h-3 bg-gray-200 rounded w-2/3 mt-2" />
          </CardHeader>
          <CardContent>
            <div class="h-3 bg-gray-200 rounded w-full" />
            <div class="h-3 bg-gray-200 rounded w-1/2 mt-2" />
          </CardContent>
        </Card>
      </div>
    </div>

    <!-- Empty State -->
    <EmptyState
      v-else-if="playbooks.length === 0"
      :title="isFiltered ? t('empty.noPlaybooksFound') : t('empty.noPlaybooksCreated')"
      :description="isFiltered ? t('empty.adjustSearch') : t('empty.createFirst')"
      illustration="/bale/playbook.svg"
      :action="isFiltered ? undefined : t('actions.createFirstPlaybook')"
      @click="router.push('/playbooks/new')"
    />

    <!-- Playbooks Grid View -->
    <div v-else-if="viewMode === 'grid'" class="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
      <Card
        v-for="playbook in playbooks"
        :key="playbook.id"
        class="hover:shadow-md transition-shadow cursor-pointer"
        :class="{ 'data-settle': isNewPlaybook(playbook.id) }"
        @click="editPlaybook(playbook.id)"
      >
        <CardHeader>
          <div class="flex items-start justify-between">
            <div class="space-y-2">
              <div class="flex items-center space-x-2 rtl:space-x-reverse">
                <Badge :variant="getStatusVariant(playbook.status || 'draft')">
                  {{ getStatusLabel(playbook.status || "draft") }}
                </Badge>
              </div>
              <h3 class="font-semibold">
                {{ playbook.title }}
              </h3>
              <p class="text-sm text-neutral-muted">
                {{ playbook.description }}
              </p>
            </div>
            <!-- The menu renders inside the card, so stop its clicks from opening the playbook -->
            <div class="shrink-0" @click.stop>
              <DropdownMenu>
                <DropdownMenuTrigger as-child>
                  <Button
                    variant="ghost"
                    size="sm"
                    data-testid="playbook-card-menu"
                    :tooltip="t('actions.moreActions')"
                  >
                    <MoreHorizontal class="h-4 w-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem @click="editPlaybook(playbook.id)">
                    <Pencil class="me-2 h-4 w-4" />
                    {{ t("actions.edit") }}
                  </DropdownMenuItem>
                  <DropdownMenuItem @click="duplicatePlaybook(playbook.id)">
                    <Copy class="me-2 h-4 w-4" />
                    {{ t("actions.duplicate") }}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    v-if="playbook.status === 'active'"
                    @click="archivePlaybook(playbook.id)"
                  >
                    <Archive class="me-2 h-4 w-4" />
                    {{ t("actions.archive") }}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    v-else-if="playbook.status === 'archived'"
                    @click="restorePlaybook(playbook.id)"
                  >
                    <ArchiveRestore class="me-2 h-4 w-4" />
                    {{ t("actions.restoreAsDraft") }}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem class="text-destructive" @click="deletePlaybook(playbook.id)">
                    <Trash2 class="me-2 h-4 w-4" />
                    {{ t("actions.deletePlaybook") }}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <div class="space-y-3">
            <div v-if="playbook.created_at" class="flex items-center justify-between text-sm">
              <span class="text-neutral-muted">{{ t("table.created") }}:</span>
              <span class="font-medium">{{ formatDateTime(new Date(playbook.created_at)) }}</span>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>

    <!-- Playbooks Table View -->
    <Card v-else>
      <CardHeader>
        <h3 class="text-lg font-medium">{{ t("table.playbooks") }}</h3>
      </CardHeader>
      <CardContent>
        <div class="overflow-x-auto">
          <table class="w-full">
            <thead>
              <tr class="border-b">
                <th class="text-start py-3 px-4 font-medium">{{ t("table.name") }}</th>
                <th class="text-start py-3 px-4 font-medium">{{ t("table.status") }}</th>
                <th class="text-start py-3 px-4 font-medium">{{ t("table.created") }}</th>
                <th class="text-start py-3 px-4 font-medium">{{ t("table.actions") }}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="playbook in playbooks"
                :key="playbook.id"
                class="border-b hover:bg-background-secondary cursor-pointer"
                :class="{ 'data-settle': isNewPlaybook(playbook.id) }"
                @click="editPlaybook(playbook.id)"
              >
                <td class="py-3 px-4">
                  <div>
                    <div class="font-medium">
                      {{ playbook.title }}
                    </div>
                    <div class="text-sm text-neutral-muted">
                      {{ playbook.description }}
                    </div>
                  </div>
                </td>
                <td class="py-3 px-4">
                  <Badge :variant="getStatusVariant(playbook.status || 'draft')">
                    {{ getStatusLabel(playbook.status || "draft") }}
                  </Badge>
                </td>
                <td class="py-3 px-4 text-sm">
                  {{ playbook.created_at ? formatDateTime(new Date(playbook.created_at)) : "-" }}
                </td>
                <td class="py-3 px-4">
                  <ButtonGroup>
                    <Button
                      variant="ghost"
                      size="sm"
                      :tooltip="t('actions.duplicate')"
                      @click.stop="duplicatePlaybook(playbook.id)"
                    >
                      <Copy class="h-4 w-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      :tooltip="t('actions.deletePlaybook')"
                      @click.stop="deletePlaybook(playbook.id)"
                    >
                      <Trash2 class="h-4 w-4" />
                    </Button>
                  </ButtonGroup>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </CardContent>
    </Card>

    <!-- Pagination -->
    <DataPagination
      v-if="!loading && totalPlaybooks > 0"
      :current-page="currentPage"
      :total-pages="totalPages"
      :items-per-page="pageSize"
      :total-items="totalPlaybooks"
      @page-change="handlePageChange"
      @items-per-page-change="handleItemsPerPageChange"
    />

    <!-- Delete Confirmation Dialog -->
    <ConfirmDialog
      v-model:open="showDeleteDialog"
      :title="deleteDialogTitle"
      :description="deleteDialogDescription"
      :confirm-text="$t('common.delete')"
      :destructive="true"
      @confirm="confirmDelete"
    />
  </Page>
</template>

<script setup lang="ts">
import {
  Plus,
  Book,
  Play,
  Zap,
  Search,
  LayoutGrid,
  List,
  MoreHorizontal,
  Copy,
  Trash2,
  Sparkles,
  LayoutTemplate,
  Pencil,
  Archive,
  ArchiveRestore,
} from "lucide-vue-next";

import { useRouter } from "vue-router";
import { refDebounced } from "@vueuse/core";
import { useToast } from "~/composables/useToast";
import type { Playbook } from "~/types/playbook";
import { HayApi } from "@/utils/api";
import DataPagination from "@/components/DataPagination.vue";
import MetricCard from "@/components/MetricCard.vue";
import { markdownToTiptapJSON } from "@/utils/markdownToTiptap";
import { PlaybookStatus } from "~/types/playbook";
import type { RouterOutputs } from "@/types/trpc";

const { t, locale } = useI18n();
const toast = useToast();
const router = useRouter();
const { formatDateTime } = useOrgDateTime();

// Ready-made playbooks (D8-14): created as a draft, then opened in the editor.
type PlaybookTemplate = RouterOutputs["playbooks"]["templates"][number];
const templates = ref<PlaybookTemplate[]>([]);
const creatingFromTemplate = ref(false);

const loadTemplates = async () => {
  if (templates.value.length) return;
  try {
    templates.value = await HayApi.playbooks.templates.query({
      locale: locale.value as "en" | "nl" | "pt-BR",
    });
  } catch (error) {
    console.error("Failed to load playbook templates:", error);
    toast.error(t("templates.loadFailed"));
  }
};

const createFromTemplate = async (template: PlaybookTemplate) => {
  creatingFromTemplate.value = true;
  try {
    const document = markdownToTiptapJSON(template.instructions);
    const created = await HayApi.playbooks.create.mutate({
      title: template.title,
      trigger: template.trigger,
      description: template.description,
      instructions: { ...document, type: document.type ?? "doc" },
      status: PlaybookStatus.DRAFT,
    });
    // Long enough to read: it says which action the playbook still needs.
    toast.success(t("templates.created"), template.setup, 12000);
    router.push(`/playbooks/${created.id}`);
  } catch (error) {
    console.error("Failed to create playbook from template:", error);
    toast.error(t("templates.createFailed"));
  } finally {
    creatingFromTemplate.value = false;
  }
};

// Reactive state
const searchQuery = ref("");
const selectedCategory = ref("");
const selectedStatus = ref("");
const viewMode = ref<"grid" | "table">("grid");
const { page: currentPage, pageSize, setPage, setPageSize } = usePagination();

// The list is searched, filtered and paged on the server.
const debouncedSearch = refDebounced(searchQuery, 300);
watch([debouncedSearch, selectedStatus], () => {
  if (currentPage.value !== 1) setPage(1);
});

const {
  data: listData,
  loading,
  refreshing,
  error: playbooksError,
  keyHash,
  setData: setListData,
} = useCachedQuery(
  () =>
    [
      "playbooks",
      "list",
      {
        page: currentPage.value,
        limit: pageSize.value,
        search: debouncedSearch.value.trim(),
        status: selectedStatus.value,
      },
    ] as const,
  async ([, , params]) => {
    const result = await HayApi.playbooks.list.query({
      pagination: { page: params.page, limit: params.limit },
      ...(params.search && { search: { query: params.search } }),
      ...(params.status && { filters: { status: params.status as PlaybookStatus } }),
    });
    return { items: result.items as Playbook[], total: result.pagination.total };
  },
);
const playbooks = computed(() => listData.value?.items ?? []);
const totalPlaybooks = computed(() => listData.value?.total ?? 0);
const isNewPlaybook = useNewRows(playbooks, keyHash);
const isFiltered = computed(() => !!debouncedSearch.value.trim() || !!selectedStatus.value);

const setPlaybooks = (update: (items: Playbook[]) => Playbook[]) =>
  setListData((list) => ({ ...list, items: update(list.items) }));

watch(playbooksError, (failure) => {
  // With playbooks on screen a failed background refresh stays quiet.
  if (failure && !listData.value) toast.error(t("toast.loadFailed"));
});

// Counts across every page, for the summary cards.
const { data: counts, refresh: refreshCounts } = useCachedQuery(
  () => ["playbooks", "counts"] as const,
  () => HayApi.playbooks.counts.query(),
);

const stats = computed(() => {
  const active = counts.value?.active ?? 0;
  const total = active + (counts.value?.draft ?? 0) + (counts.value?.archived ?? 0);

  return {
    total,
    active,
    avgSuccessRate: 0, // This would need to be calculated from actual usage data
    totalTriggers: 0, // This would need to be calculated from actual usage data
    newThisMonth: 0, // This would need to be calculated based on created_at dates
  };
});

// Total pages
const totalPages = computed(() => Math.ceil(totalPlaybooks.value / pageSize.value));

// Methods
const _getCategoryLabel = (category: string) => {
  const labels = {
    "customer-support": "Customer Support",
    sales: "Sales",
    technical: "Technical",
    custom: "Custom",
  };
  return labels[category as keyof typeof labels] || category;
};

const getStatusVariant = (
  status: string,
): "default" | "destructive" | "outline" | "secondary" | "success" => {
  const variants: Record<string, "default" | "destructive" | "outline" | "secondary" | "success"> =
    {
      active: "success",
      archived: "secondary",
      draft: "outline",
    };
  return variants[status as keyof typeof variants] || "default";
};

const getStatusLabel = (status: string): string => {
  const key = `filters.status${status.charAt(0).toUpperCase()}${status.slice(1)}`;
  return t(key);
};

const toggleView = () => {
  viewMode.value = viewMode.value === "grid" ? "table" : "grid";
};

const editPlaybook = (id: string) => {
  router.push(`/playbooks/${id}`);
};

const duplicatePlaybook = async (id: string) => {
  const playbook = playbooks.value.find((p) => p.id === id);
  if (!playbook) return;

  try {
    const copy = await HayApi.playbooks.duplicate.mutate({
      id,
      title: t("actions.copyTitle", { name: playbook.title }).slice(0, 255),
    });
    toast.success(t("toast.duplicateSuccess"));
    router.push(`/playbooks/${copy.id}`);
  } catch (error) {
    console.error("Failed to duplicate playbook:", error);
    toast.error(t("toast.duplicateFailed"));
  }
};

const setPlaybookStatus = async (id: string, status: PlaybookStatus, successMessage: string) => {
  try {
    await HayApi.playbooks.update.mutate({ id, data: { status } });
    setPlaybooks((list) => list.map((p) => (p.id === id ? { ...p, status } : p)));
    void refreshCounts();
    toast.success(successMessage);
  } catch (error) {
    console.error("Failed to update playbook status:", error);
    toast.error(t("toast.statusFailed"));
  }
};

const archivePlaybook = (id: string) =>
  setPlaybookStatus(id, PlaybookStatus.ARCHIVED, t("toast.archiveSuccess"));

// Back to draft, not active: going live again stays an explicit publish from the editor.
const restorePlaybook = (id: string) =>
  setPlaybookStatus(id, PlaybookStatus.DRAFT, t("toast.restoreSuccess"));

// Delete dialog state
const showDeleteDialog = ref(false);
const playbookToDelete = ref<Playbook | null>(null);
const deleteDialogTitle = ref(t("delete.title"));
const deleteDialogDescription = ref("");

const deletePlaybook = (id: string) => {
  const playbook = playbooks.value.find((p) => p.id === id);
  if (!playbook) return;

  playbookToDelete.value = playbook;
  deleteDialogDescription.value = t("delete.confirmMessage", { name: playbook.title });
  showDeleteDialog.value = true;
};

const confirmDelete = async () => {
  if (!playbookToDelete.value) return;

  try {
    const deletedId = playbookToDelete.value.id;
    await HayApi.playbooks.delete.mutate({ id: deletedId });

    // Remove from local list
    setPlaybooks((list) => list.filter((p) => p.id !== deletedId));
    void refreshCounts();

    toast.success(t("toast.deleteSuccess"));
  } catch (error) {
    console.error("Failed to delete playbook:", error);
    toast.error(t("toast.deleteFailed"));
  } finally {
    playbookToDelete.value = null;
    showDeleteDialog.value = false;
  }
};

// Pagination handlers
const handlePageChange = (page: number) => {
  setPage(page);
};

const handleItemsPerPageChange = (itemsPerPage: number) => {
  setPageSize(itemsPerPage); // Resets to page 1, persists the preference, syncs the URL
};

// Set page meta
definePageMeta({
  layout: "default",
  // middleware: 'auth',
});

// Head management
useHead({
  title: t("page.headTitle"),
  meta: [
    {
      name: "description",
      content: t("page.description"),
    },
  ],
});
</script>
