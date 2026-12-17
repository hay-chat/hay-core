<template>
  <div class="min-h-screen bg-gray-50 flex flex-col items-center justify-center px-4 login-bg">
    <!-- Logo -->
    <div class="mb-8">
      <img src="/images/hay-chat-logo.svg" alt="Hay.chat" width="148" height="30" />
    </div>

    <!-- Error Card -->
    <div
      class="bg-white py-8 px-6 shadow-lg sm:rounded-lg sm:px-10 border border-gray-200 max-w-md w-full text-center"
    >
      <div class="text-6xl font-bold text-gray-900 mb-2">
        {{ error?.statusCode || 500 }}
      </div>
      <h1 class="text-xl font-semibold text-gray-900 mb-2">
        {{ title }}
      </h1>
      <p class="text-sm text-neutral-muted mb-6">
        {{ description }}
      </p>
      <button
        class="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-white shadow-sm hover:bg-primary/90 transition-colors"
        @click="handleGoHome"
      >
        Go back home
      </button>
    </div>

    <!-- Footer -->
    <div class="mt-8 text-center text-sm text-neutral-muted">
      <p>&copy; {{ new Date().getFullYear() }} Hay.chat. All rights reserved.</p>
    </div>
  </div>
</template>

<script setup lang="ts">
const props = defineProps<{
  error: {
    statusCode: number;
    statusMessage?: string;
    message?: string;
  };
}>();

const title = computed(() => {
  switch (props.error?.statusCode) {
    case 404:
      return "Page not found";
    case 403:
      return "Access denied";
    case 500:
      return "Server error";
    default:
      return "Something went wrong";
  }
});

const description = computed(() => {
  switch (props.error?.statusCode) {
    case 404:
      return "The page you're looking for doesn't exist or has been moved.";
    case 403:
      return "You don't have permission to access this resource.";
    case 500:
      return "We're experiencing technical difficulties. Please try again later.";
    default:
      return props.error?.message || "An unexpected error occurred. Please try again.";
  }
});

const handleGoHome = () => {
  clearError({ redirect: "/" });
};
</script>

<style>
.login-bg {
  background-image: url("/images/login-background.svg");
  background-size: cover;
  background-position: center;
}
</style>
