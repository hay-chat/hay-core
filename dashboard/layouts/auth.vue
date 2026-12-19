<template>
  <div
    class="min-h-screen bg-gray-50 flex flex-col justify-center py-12 px-4 sm:px-6 lg:px-8 login-bg"
  >
    <!-- Content -->
    <div class="relative">
      <!-- Header -->
      <div class="sm:mx-auto sm:w-full sm:max-w-md">
        <div class="flex justify-center">
          <div class="flex items-center space-x-2 rtl:space-x-reverse">
            <img src="/images/hay-chat-logo.svg" alt="Hay.chat" width="148" height="30" />
          </div>
        </div>
      </div>

      <!-- Main content area -->
      <div class="mt-8 sm:mx-auto sm:w-full sm:max-w-md">
        <div class="bg-white py-8 px-4 shadow-lg rounded-lg sm:px-10 border border-gray-200">
          <slot />
        </div>
      </div>

      <!-- Footer -->
      <div class="mt-8 text-center text-sm text-neutral-muted">
        <p>{{ $t("footer.rightsReserved", { year: new Date().getFullYear() }) }}</p>
        <div class="mt-2 flex justify-center gap-4">
          <NuxtLink
            :to="privacyPolicyUrl($i18n.locale)"
            target="_blank"
            class="hover:text-gray-900 transition-colors"
          >
            {{ $t("footer.privacyPolicy") }}
          </NuxtLink>
          <NuxtLink
            :to="termsUrl($i18n.locale)"
            target="_blank"
            class="hover:text-gray-900 transition-colors"
          >
            {{ $t("footer.termsOfService") }}
          </NuxtLink>
          <NuxtLink
            to="https://hay.chat/contact/"
            target="_blank"
            class="hover:text-gray-900 transition-colors"
          >
            {{ $t("footer.support") }}
          </NuxtLink>
        </div>
      </div>
    </div>
  </div>
</template>

<style>
.login-bg {
  background-image: url("/images/login-background.svg");
  background-size: cover;
  background-position: center;
}
</style>
