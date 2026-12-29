/**
 * Optional Android Foreground Service bridge for MeshStore (Capacitor).
 *
 * Safe to load on web, iOS, and Android:
 * - No-ops outside native Android Capacitor runtimes.
 * - Wraps plugin calls in try/catch so missing plugins never break the app.
 *
 * Usage:
 *   await window.MeshStoreAndroidBridge.start();
 *   await window.MeshStoreAndroidBridge.stop();
 */
(function (global) {
  'use strict';

  var NOTIFICATION_ID = 1001;
  var CHANNEL_ID = 'meshstore_p2p_sync';
  var SERVICE_TITLE = 'MeshStore Running';
  var SERVICE_BODY = 'MeshStore Running — Keeping P2P storage online';
  var isRunning = false;

  function getCapacitor() {
    return global.Capacitor || null;
  }

  function isAndroidNative() {
    try {
      var cap = getCapacitor();
      return Boolean(
        cap &&
          typeof cap.isNativePlatform === 'function' &&
          cap.isNativePlatform() &&
          typeof cap.getPlatform === 'function' &&
          cap.getPlatform() === 'android'
      );
    } catch (_err) {
      return false;
    }
  }

  function getPlugin() {
    try {
      var cap = getCapacitor();
      return (cap && cap.Plugins && cap.Plugins.ForegroundService) || null;
    } catch (_err) {
      return null;
    }
  }

  async function start() {
    if (!isAndroidNative() || isRunning) {
      return false;
    }

    var plugin = getPlugin();
    if (!plugin || typeof plugin.startForegroundService !== 'function') {
      return false;
    }

    try {
      if (typeof plugin.requestPermissions === 'function') {
        await plugin.requestPermissions();
      }
      if (typeof plugin.createNotificationChannel === 'function') {
        await plugin.createNotificationChannel({
          id: CHANNEL_ID,
          name: 'MeshStore P2P Sync',
          description: 'Keeps MeshStore P2P storage active in the background',
          importance: 2
        });
      }

      await plugin.startForegroundService({
        id: NOTIFICATION_ID,
        title: SERVICE_TITLE,
        body: SERVICE_BODY,
        smallIcon: 'ic_stat_icon_config_sample',
        notificationChannelId: CHANNEL_ID
      });

      isRunning = true;
      return true;
    } catch (err) {
      console.warn('[MeshStoreAndroidBridge] Failed to start foreground service:', err);
      return false;
    }
  }

  async function stop() {
    if (!isAndroidNative() || !isRunning) {
      return false;
    }

    var plugin = getPlugin();
    if (!plugin || typeof plugin.stopForegroundService !== 'function') {
      return false;
    }

    try {
      await plugin.stopForegroundService();
      isRunning = false;
      return true;
    } catch (err) {
      console.warn('[MeshStoreAndroidBridge] Failed to stop foreground service:', err);
      return false;
    }
  }

  global.MeshStoreAndroidBridge = {
    isAndroidNative: isAndroidNative,
    isRunning: function () {
      return isRunning;
    },
    start: start,
    stop: stop
  };
})(typeof window !== 'undefined' ? window : this);
