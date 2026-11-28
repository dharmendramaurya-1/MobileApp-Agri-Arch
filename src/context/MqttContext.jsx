// src/context/MqttContext.jsx
import AsyncStorage from "@react-native-async-storage/async-storage";
import NetInfo from "@react-native-community/netinfo";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";

import {
  getActiveDevice,
  getAllThings,
  setActiveDevice
} from "../services/identify/identify";
import {
  loadLastData,
  saveLastData
} from "../services/lastDataCache";
import {
  disconnectMqtt,
  getMqttClient,
  isMqttConnected,
  onMqttConnectionChange,
  publishWithRetry,
  reconnectMqtt as reconnectMqttClient,
  updateMqttPassword
} from "../services/mqttClient";
import {
  getDefaultDeviceStatus,
  parseDeviceStatus,
  parseEventMask,
  parseCleanTankState,
  parseSensorFaults,
} from "../utils/deviceStatusParser";
import { parseSenMLToObject } from "../utils/senmlParser";
import { useAuth } from "./AuthContext";

// ── Defaults ──
const DEFAULT_SENSOR_DATA = {
  ambientTemperature: null,
  ambientHumidity: null,
  waterTemperature: null,
  co2Level: null,
  ecValue: null,
  phValue: null,
  waterLevel: null,
  lightLevel: null,
  ppfd: null,
  deviceStatus: null,
  water_pump: null,
  water_ILvalve: null,
  water_OLvalve: null,
  nutrient_pump: null,
  ac_stat: null,
  soilMoisture: null,
  cropId: null,
  lastUpdated: null,
};

const DEFAULT_ACTUATOR_STATUS = {
  water_pump: null,
  water_ILvalve: null,
  water_OLvalve: null,
  nutrient_pump: null,
  ac_stat: null,
  water_pump_on_time: null,
  water_pump_interval: null,
  nutrient_pump_duration: null,
  nutrient_pump_on_time: null,
  lastUpdated: null,
};

const DEFAULT_CROP_SETTINGS = {
  CropId: null,
  cropName: null,
  variety: null,
  tempLow: null,
  tempHigh: null,
  humidityLow: null,
  humidityHigh: null,
  waterTempLow: null,
  waterTempHigh: null,
  waterLevelLow: null,
  waterLevelHigh: null,
  phLow: null,
  phHigh: null,
  co2Low: null,
  co2High: null,
  luxLow: null,
  luxHigh: null,
  ecLow: null,
  ecHigh: null,
  dimming: null,
  ppdmin: null,
  ppdmax: null,
  ppmin: null,
  ppmax: null,
  germinationRate: null,
  durationDays: null,
  photoperiod: null,
  expectedYield: null,
  lastUpdated: null,
};

export const DEFAULT_TIMINGS = {
  ECA_DI: 3600,
  ECAP_OT: 10,
  WPONT: 120,
  WPINT: 900,
  ECB_DI: 3600,
  ECBP_OT: 10,
  NP_DI: 3600,
  NP_OT: 10,
  pHPU_ONT: 5,
  pHPD_ONT: 5,
  pHPU_DI: 3600,
  pHPD_DI: 3600,
  LPP_OT: 43200,
  LLP_DI: 43200,
};

const DEFAULT_CONFIG = {
  report_interval: 180,
  sampling_interval: 30,
  auto_mode: false,
  bypaslvl: false,
  lastUpdated: null,
};

// ── Device Configuration ──
const DEVICE_CONFIG = {
  water_pump: {
    displayName: "Water Pump",
    icon: "water",
    description: "Main water circulation pump",
    category: "pump",
  },
  water_ILvalve: {
    displayName: "Inlet Valve",
    icon: "arrow-down-circle",
    description: "Water inlet control valve",
    category: "valve",
  },
  water_OLvalve: {
    displayName: "Outlet Valve",
    icon: "arrow-up-circle",
    description: "Water outlet control valve",
    category: "valve",
  },
  nutrient_pump: {
    displayName: "Nutrient Pump",
    icon: "leaf",
    description: "Nutrient solution pump",
    category: "pump",
  },
  ac_stat: {
    displayName: "AC Status",
    icon: "thermometer",
    description: "AC control status",
    category: "system",
  },
};

const MqttContext = createContext(undefined);

// ── Storage keys ──
const STORAGE_KEYS = {
  EXTERNAL_KEY: 'external_key',
  ACTIVE_DEVICE_ID: 'active_device_id',
  PUBLISHER_ID: 'publisher_id',
  REPORT_INTERVAL: 'report_interval',
  TIMEOUT_DURATION: 'timeout_duration',
  DEVICES_DATA: 'devices_data',
  SELECTED_DEVICE_ID: 'selected_device_id',
  SELECTED_DEVICE_NAME: 'selected_device_name',
  SELECTED_EXTERNAL_KEY: 'selected_external_key',
};

// ── Constants ──
// Timer 1: GET_STATUS response watchdog (1 minute)
const GET_STATUS_RESPONSE_TIMEOUT = 60 * 1000;

// Timer 2: DATA / GET_STAT topic watchdog
// Device defaults to 180s report interval. Watchdog must allow at least 2 full intervals + buffer (5 mins safe base).
const DATA_TOPIC_TIMEOUT = 5 * 60 * 1000; // 5 minutes (300 seconds)
const OFFLINE_GRACE_PERIOD = 60 * 1000; // 60 seconds grace period

const STATUS_UPDATE_DELAY = 0;
const APP_RESUME_DELAY = 300;
const MAX_RESUME_WAIT_ATTEMPTS = 30;

// ── Helper Functions ──
function parseActuatorToDevices(raw) {
  try {
    const records = JSON.parse(raw);
    const result = [];
    const actuatorNameMap = {
      WatPmp: "water_pump",
      Wat_ILV: "water_ILvalve",
      Wat_OLV: "water_OLvalve",
      NUT_PMP: "nutrient_pump",
      AC_Stat: "ac_stat",
    };
    const timingNameMap = {
      WPONT: "water_pump_on_time",
      WPINT: "water_pump_interval",
      NP_DI: "nutrient_pump_duration",
      NP_OT: "nutrient_pump_on_time",
    };
    for (const r of records) {
      if (!r.n) continue;
      if (r.n in timingNameMap && r.v !== undefined) {
        result.push({ timingKey: timingNameMap[r.n], value: r.v });
        continue;
      }
      if (r.vb === undefined) continue;
      const deviceName = actuatorNameMap[r.n] || r.n;
      if (deviceName in DEVICE_CONFIG) {
        const config = DEVICE_CONFIG[deviceName];
        result.push({
          id: deviceName,
          n: deviceName,
          vb: r.vb,
          displayName: config.displayName,
          icon: config.icon,
          description: config.description,
          category: config.category,
        });
      }
    }
    return result;
  } catch (e) {
    console.log("⚠️ Device parse error:", e);
    return [];
  }
}

function buildActuatorPayload(status, externalKey, previousStatus = {}, isBuzzerActive = undefined) {
  const p = (key, def) => status[key] ?? previousStatus[key] ?? def;
  
  let dimVal;
  if (status.dimming !== undefined || status.Dimm !== undefined || status.dimm !== undefined) {
    const raw = status.dimming ?? status.Dimm ?? status.dimm;
    dimVal = (!isNaN(raw) && raw !== null) ? Math.max(0, Math.min(100, Math.round(Number(raw)))) : 0;
  } else if (previousStatus.dimming !== undefined || previousStatus.Dimm !== undefined || previousStatus.dimm !== undefined) {
    const raw = previousStatus.dimming ?? previousStatus.Dimm ?? previousStatus.dimm;
    dimVal = (!isNaN(raw) && raw !== null) ? Math.max(0, Math.min(100, Math.round(Number(raw)))) : 0;
  } else {
    dimVal = 0;
  }

  const ledVal = status.led !== undefined
    ? Boolean(status.led)
    : (previousStatus.led !== undefined ? Boolean(previousStatus.led) : dimVal > 0);

  // Determine if buzzer is currently active/ringing on hardware
  const buzzerCurrentlyActive = (isBuzzerActive !== undefined)
    ? Boolean(isBuzzerActive)
    : Boolean(previousStatus.buzzer || previousStatus.buzzerStatus);

  // BUZ_ACK boolean value (always sent in actuator payload):
  // - If buzzer is ON: send true ONLY to turn it off (acknowledge / silence)
  // - If buzzer is OFF: BUZ_ACK is strictly false
  let buzAckVal = false;
  if (buzzerCurrentlyActive) {
    if (status.BUZ_ACK !== undefined) {
      buzAckVal = Boolean(status.BUZ_ACK);
    } else if (status.buz_ack !== undefined) {
      buzAckVal = Boolean(status.buz_ack);
    } else if (status.buzzer === false) {
      // Buzzer was ON and is now being switched OFF
      buzAckVal = true;
    }
  } else {
    // Buzzer is OFF: BUZ_ACK is strictly false
    buzAckVal = false;
  }

  const payload = [
    { n: "WatPmp", vb: p('water_pump', false) },
    { n: "Wat_ILV", vb: p('water_ILvalve', false) },
    { n: "Wat_OLV", vb: p('water_OLvalve', false) },
    { n: "NUT_PMP", vb: p('nutrient_pump', false) },
    { n: "AC_Stat", vb: p('ac_stat', false) },
    { n: "Led", vb: ledVal },
    { n: "Dimm", v: dimVal },
    { n: "BUZ_ACK", vb: buzAckVal },
  ];

  return payload;
}

function buildSettingsPayload(settings, externalKey) {
  const ppdmin = (settings.ppdmin !== undefined && settings.ppdmin !== null) ? Number(settings.ppdmin) : (settings.ppfd_min ?? 0);
  const ppdmax = (settings.ppdmax !== undefined && settings.ppdmax !== null) ? Number(settings.ppdmax) : (settings.ppfd_max ?? 0);
  const ppmin = (settings.ppmin !== undefined && settings.ppmin !== null) ? Number(settings.ppmin) : (settings.photo_period_min ?? 0);
  const ppmax = (settings.ppmax !== undefined && settings.ppmax !== null) ? Number(settings.ppmax) : (settings.photo_period_max ?? 0);

  return [
    { bn: `urn:dev:${externalKey}:`, bt: Math.floor(Date.now() / 1000) },
    { n: "CropId", v: settings.CropId ?? 0 },
    { n: "AMBTL", v: settings.tempLow },
    { n: "AMTHI", v: settings.tempHigh },
    { n: "HUMLO", v: settings.humidityLow },
    { n: "HUMHI", v: settings.humidityHigh },
    { n: "pHLO", v: settings.phLow },
    { n: "pHHI", v: settings.phHigh },
    { n: "Co2LO", v: settings.co2Low },
    { n: "Co2HI", v: settings.co2High },
    { n: "LUXLO", v: settings.luxLow },
    { n: "LUXHI", v: settings.luxHigh },
    { n: "ECL", v: settings.ecLow },
    { n: "ECH", v: settings.ecHigh },
    { n: "Dimm", v: (settings.dimming !== undefined && settings.dimming !== null && !isNaN(settings.dimming)) ? Number(settings.dimming) : 75 },
    { n: "ppdmin", v: Number(ppdmin) },
    { n: "ppdmax", v: Number(ppdmax) },
    { n: "ppmin", v: Number(ppmin) },
    { n: "ppmax", v: Number(ppmax) },
  ];
}

function buildTimingsPayload(timings = {}) {
  const t = (key, def) => {
    const val = timings[key];
    return (val !== undefined && val !== null && !isNaN(val)) ? Number(val) : def;
  };
  return [
    { n: "ECA_DI", v: t("ECA_DI", 3600) },
    { n: "ECAP_OT", v: t("ECAP_OT", 10) },
    { n: "WPONT", v: t("WPONT", 120) },
    { n: "WPINT", v: t("WPINT", 900) },
    { n: "ECB_DI", v: t("ECB_DI", 3600) },
    { n: "ECBP_OT", v: t("ECBP_OT", 10) },
    { n: "NP_DI", v: t("NP_DI", 3600) },
    { n: "NP_OT", v: t("NP_OT", 10) },
    { n: "pHPU_ONT", v: t("pHPU_ONT", 5) },
    { n: "pHPD_ONT", v: t("pHPD_ONT", 5) },
    { n: "LPP_OT", v: t("LPP_OT", 43200) },
    { n: "LLP_DI", v: t("LLP_DI", t("LPP_DI", 43200)) },
  ];
}

function buildCleanTankPayload(isCleaning) {
  return [
    { n: "CleanTank", vb: Boolean(isCleaning) }
  ];
}

function buildConfigPayload(deviceId, config, previousConfig = {}) {
  const reportInterval = config.report_interval ?? previousConfig.report_interval ?? 180;
  const samplingInterval = config.sampling_interval ?? previousConfig.sampling_interval ?? 30;
  const autoMode = config.auto_mode ?? previousConfig.auto_mode ?? false;
  const bypaslvl = config.bypaslvl ?? previousConfig.bypaslvl ?? false;
  // BootAck is strictly one-shot: only true when explicitly requested for reboot, never persisted or inherited!
  const bootAck = config.boot_ack === true;

  return [
    { n: "RPT_INT", v: reportInterval },
    { n: "SAMP_INT", v: samplingInterval },
    { n: "AutoMode", vb: autoMode },
    { n: "bypaslvl", vb: Boolean(bypaslvl) },
    { n: "BootAck", vb: bootAck },
  ];
}

const generateRequestId = () => {
  return Math.random().toString(16).substring(2, 10).toUpperCase();
};

const buildGetStatusPayload = (requestId) => {
  return JSON.stringify([
    {
      cmd: "GET_STATUS",
      request_id: requestId
    }
  ]);
};

export const MqttProvider = ({ children }) => {
  // ── State ──
  const [devicesData, setDevicesData] = useState({});
  const [deviceConnectionStatus, setDeviceConnectionStatus] = useState({});
  const [deviceOnlineStatus, setDeviceOnlineStatus] = useState({});
  const [deviceCheckingStatus, setDeviceCheckingStatus] = useState({});
  const [deviceInitialLoadStatus, setDeviceInitialLoadStatus] = useState({});
  const [deviceInitialLoadComplete, setDeviceInitialLoadComplete] = useState({});

  const backgroundGraceTimerRef = useRef(null);
  const backgroundGraceActiveRef = useRef(false);
  const liveDataSubscribersRef = useRef(new Set());
  const [selectedDeviceId, setSelectedDeviceId] = useState(null);
  const [selectedDeviceName, setSelectedDeviceName] = useState(null);
  const [selectedExternalKey, setSelectedExternalKey] = useState(null);

  const [sensorData, setSensorData] = useState(DEFAULT_SENSOR_DATA);
  const [actuatorStatus, setActuatorStatus] = useState(DEFAULT_ACTUATOR_STATUS);
  const [cropSettings, setCropSettings] = useState(DEFAULT_CROP_SETTINGS);
  const [deviceConfig, setDeviceConfig] = useState(DEFAULT_CONFIG);
  const [devices, setDevices] = useState([]);
  const [deviceStatus, setDeviceStatus] = useState(null);
  const [deviceStatusFlags, setDeviceStatusFlags] = useState(getDefaultDeviceStatus());

  const [isConnected, setIsConnected] = useState(false);
  const [isReady, setIsReady] = useState(false);
  const [externalKey, setExternalKey] = useState(null);
  const [mqttClient, setMqttClient] = useState(null);
  const [isInitializing, setIsInitializing] = useState(false);
  const [hasReceivedData, setHasReceivedData] = useState(false);
  const [isLiveData, setIsLiveData] = useState(false);
  const [connectionState, setConnectionState] = useState('idle');
  const [hasEverBeenOnline, setHasEverBeenOnline] = useState(false);

  const [availableDevices, setAvailableDevices] = useState([]);
  const [activeDeviceId, setActiveDeviceId] = useState(null);
  const [isSwitchingDevice, setIsSwitchingDevice] = useState(false);

  const [reportInterval, setReportInterval] = useState(180);
  const [timeoutDuration, setTimeoutDuration] = useState(3600);

  const [isNetworkAvailable, setIsNetworkAvailable] = useState(true);
  const isNetworkAvailableRef = useRef(true);

  const [appState, setAppState] = useState(AppState.currentState);
  const [isAppInBackground, setIsAppInBackground] = useState(false);

  // ── Refs ──
  const timeoutCheckInterval = useRef(null);
  const statusResponseTimersRef = useRef({});
  const lastDataReceivedTime = useRef(null);
  const initialResponseTimer = useRef(null);
  const hasReceivedDataRef = useRef(false);
  const activeDeviceIdRef = useRef(null);
  const hasEverBeenOnlineRef = useRef(false);
  const sensorDataKeyRef = useRef(null);
  const pendingRequestIds = useRef({});
  const isMountedRef = useRef(true);
  const connectionCheckInterval = useRef(null);
  const hasInitializedRef = useRef(false);
  const unsubscribeRef = useRef(null);
  const networkUnsubscribeRef = useRef(null);
  const connectionCallbackUnsubscribe = useRef(null);

  const isForegroundReconnectingRef = useRef(false);
  const appStateRef = useRef(AppState.currentState);
  const externalKeyRef = useRef(null);
  const selectedExternalKeyRef = useRef(null);
  const selectedDeviceIdRef = useRef(null);
  const availableDevicesRef = useRef([]);
  const devicesDataRef = useRef({});
  const deviceOnlineStatusRef = useRef({});
  const deviceCheckingStatusRef = useRef({});
  const deviceInitialLoadStatusRef = useRef({});
  const deviceInitialLoadCompleteRef = useRef({});

  const gracePeriodActive = useRef(false);
  const foregroundResumeTimer = useRef(null);

  // ── Auto-select: tracks if user manually chose an OFFLINE device ──
  // When true, we do NOT auto-switch away even if another device comes online.
  // Reset to false when: the selected device itself comes online, or no device is selected.
  const userChoseOfflineRef = useRef(false);

  const getStatStartTime = useRef(null);
  const isUsingGetStat = useRef(true);
  const lastGetStatResponseTime = useRef({});
  const lastDataReceivedTimePerDevice = useRef({});
  const lastOnlineTimePerDevice = useRef({});

  const deviceTimeoutMs = useRef({});

  const dataTimeoutTimersRef = useRef({});
  const pendingRequestsRef = useRef({});
  const lastRequestTimeRef = useRef({});
  const statusUpdateTimerRef = useRef({});
  const statusCheckLockRef = useRef({});

  const appResumeProcessingRef = useRef(false);
  const appResumeTimeoutRef = useRef(null);
  const lastAppResumeTime = useRef(0);
  const isResumingRef = useRef(false);
  const isFreshStartRef = useRef(true);

  const { isAuthenticated, token, isLoading: authLoading, isSignupFlow } = useAuth();

  // ── Sync refs with state ──
  useEffect(() => { externalKeyRef.current = externalKey; }, [externalKey]);
  useEffect(() => { selectedExternalKeyRef.current = selectedExternalKey; }, [selectedExternalKey]);
  useEffect(() => { selectedDeviceIdRef.current = selectedDeviceId; }, [selectedDeviceId]);
  useEffect(() => { availableDevicesRef.current = availableDevices; }, [availableDevices]);
  useEffect(() => { devicesDataRef.current = devicesData; }, [devicesData]);
  useEffect(() => { deviceOnlineStatusRef.current = deviceOnlineStatus; }, [deviceOnlineStatus]);
  useEffect(() => { deviceCheckingStatusRef.current = deviceCheckingStatus; }, [deviceCheckingStatus]);
  useEffect(() => { deviceInitialLoadStatusRef.current = deviceInitialLoadStatus; }, [deviceInitialLoadStatus]);
  useEffect(() => { deviceInitialLoadCompleteRef.current = deviceInitialLoadComplete; }, [deviceInitialLoadComplete]);
  useEffect(() => { isNetworkAvailableRef.current = isNetworkAvailable; }, [isNetworkAvailable]);

  // ── Auto-select: when a device comes ONLINE, switch to it if the currently
  //    selected device is offline AND the user did not explicitly pick an offline one.
  useEffect(() => {
    // No devices or no online status recorded yet — nothing to do.
    const onlineKeys = Object.keys(deviceOnlineStatus).filter(k => deviceOnlineStatus[k] === true);
    if (onlineKeys.length === 0) return;

    const currentSelectedKey = selectedExternalKeyRef.current;

    // If the currently selected device is already online, clear the "user chose offline" flag and stop.
    if (currentSelectedKey && deviceOnlineStatus[currentSelectedKey] === true) {
      userChoseOfflineRef.current = false;
      return;
    }

    // User explicitly picked an offline device — respect their choice.
    if (userChoseOfflineRef.current) return;

    // Find the first online device in the available list (preserves list order).
    const onlineDevice = availableDevicesRef.current.find(
      d => d.external_key && deviceOnlineStatus[d.external_key] === true
    );
    if (!onlineDevice) return;

    // Don't switch if the online device is already selected.
    if (onlineDevice.external_key === currentSelectedKey) return;

    console.log(`🔄 [AutoSelect] Selected device is OFFLINE. Auto-switching to online device: ${onlineDevice.name} (${onlineDevice.external_key})`);

    // Fire-and-forget — selectDevice is async but we don't await here to avoid blocking render.
    selectDevice(onlineDevice.id, onlineDevice.name).catch(err =>
      console.error('❌ [AutoSelect] selectDevice failed:', err)
    );
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceOnlineStatus]);

  // ── Helper: Get timeout for a device ──
  const getDeviceTimeout = useCallback((deviceKey) => {
    const interval = deviceTimeoutMs.current[deviceKey] || (reportInterval || 180) * 1000;
    // Dynamic timeout: Allow at least 2 full report cycles + grace buffer (minimum 5 minutes)
    return Math.max(interval * 2 + OFFLINE_GRACE_PERIOD, DATA_TOPIC_TIMEOUT);
  }, [reportInterval]);

  // ── Helper: Set timeout for a device ──
  const setDeviceTimeout = useCallback((deviceKey, intervalSeconds) => {
    const timeoutMs = intervalSeconds * 1000;
    deviceTimeoutMs.current[deviceKey] = timeoutMs;
    console.log(`⏱️ Device ${deviceKey} report interval set to ${intervalSeconds}s`);
    return timeoutMs;
  }, []);

  // ── Helper: safely transition the global connectionState ──
  const setConnectionStateSafe = useCallback((candidate) => {
    if (candidate === 'online' || candidate === 'offline') {
      setConnectionState(candidate);
      return;
    }
    setConnectionState(candidate);
  }, []);

  // ── Helper: Update device online status ──
  const updateDeviceOnlineStatus = useCallback((deviceKey) => {
    if (!deviceKey) return;

    setDeviceOnlineStatus(prev => {
      if (prev[deviceKey] === true) return prev;
      return { ...prev, [deviceKey]: true };
    });

    setDeviceConnectionStatus(prev => {
      if (prev[deviceKey] === "online") return prev;
      return { ...prev, [deviceKey]: "online" };
    });

    if (deviceKey === selectedExternalKeyRef.current) {
      setConnectionState("online");
    }
  }, []);

  // ── Helper: Clear all timers for a device ──
  const clearAllTimersForDevice = useCallback((deviceKey) => {
    if (!deviceKey) return;

    if (statusResponseTimersRef.current[deviceKey]) {
      clearTimeout(statusResponseTimersRef.current[deviceKey]);
      delete statusResponseTimersRef.current[deviceKey];
    }

    if (dataTimeoutTimersRef.current[deviceKey]) {
      clearTimeout(dataTimeoutTimersRef.current[deviceKey]);
      delete dataTimeoutTimersRef.current[deviceKey];
    }

    if (statusUpdateTimerRef.current[deviceKey]) {
      clearTimeout(statusUpdateTimerRef.current[deviceKey]);
      delete statusUpdateTimerRef.current[deviceKey];
    }

    delete pendingRequestIds.current[deviceKey];
    delete statusCheckLockRef.current[deviceKey];
  }, []);


  // ── clearStatusResponseTimer ──
  const clearStatusResponseTimer = useCallback((deviceKey) => {
    if (!deviceKey) return;

    const timer = statusResponseTimersRef.current[deviceKey];
    if (timer) {
      clearTimeout(timer);
      delete statusResponseTimersRef.current[deviceKey];
    }
    delete pendingRequestIds.current[deviceKey];
    delete statusCheckLockRef.current[deviceKey];
  }, []);

  // ── markDeviceOnline ──
  const markDeviceOnline = useCallback((deviceKey, immediate = false) => {
    if (!deviceKey) return;

    // Clear status response timer (Timer 1)
    clearStatusResponseTimer(deviceKey);

    setDeviceCheckingStatus(prev => {
      if (prev[deviceKey] === false) return prev;
      return { ...prev, [deviceKey]: false };
    });

    setDeviceInitialLoadStatus(prev => {
      if (prev[deviceKey] === false) return prev;
      return { ...prev, [deviceKey]: false };
    });

    setDeviceInitialLoadComplete(prev => ({
      ...prev,
      [deviceKey]: true
    }));

    lastOnlineTimePerDevice.current[deviceKey] = Date.now();

    if (immediate) {
      updateDeviceOnlineStatus(deviceKey);
    } else {
      statusUpdateTimerRef.current[deviceKey] = setTimeout(() => {
        updateDeviceOnlineStatus(deviceKey);
        delete statusUpdateTimerRef.current[deviceKey];
      }, 200);
    }

    console.log(`🟢 Device ${deviceKey} is ONLINE`);
  }, [clearStatusResponseTimer, updateDeviceOnlineStatus]);

  // ── markDeviceOffline ──
  const markDeviceOffline = useCallback((deviceKey) => {
    if (!deviceKey) return;

    clearAllTimersForDevice(deviceKey);

    setDeviceCheckingStatus(prev => {
      if (prev[deviceKey] === false) return prev;
      return { ...prev, [deviceKey]: false };
    });

    setDeviceInitialLoadStatus(prev => {
      if (prev[deviceKey] === false) return prev;
      return { ...prev, [deviceKey]: false };
    });

    setDeviceInitialLoadComplete(prev => ({
      ...prev,
      [deviceKey]: true
    }));

    setDeviceOnlineStatus(prev => {
      if (prev[deviceKey] === false) return prev;
      return { ...prev, [deviceKey]: false };
    });

    setDeviceConnectionStatus(prev => {
      if (prev[deviceKey] === "offline") return prev;
      return { ...prev, [deviceKey]: "offline" };
    });

    if (deviceKey === selectedExternalKeyRef.current) {
      setConnectionState("offline");
    }

    console.log(`🔴 Device ${deviceKey} is OFFLINE`);
  }, [clearAllTimersForDevice]);

  // ── Helper: Schedule/Reset Timer 2 (Data Topic Watchdog: Dynamic 2x report interval + grace buffer) ──
  const scheduleDataTopicTimeout = useCallback((deviceKey) => {
    if (!deviceKey) return;

    if (dataTimeoutTimersRef.current[deviceKey]) {
      clearTimeout(dataTimeoutTimersRef.current[deviceKey]);
      delete dataTimeoutTimersRef.current[deviceKey];
    }

    const effectiveTimeoutMs = getDeviceTimeout(deviceKey);
    console.log(`⏱️ [${deviceKey}] Started Timer 2 (Data Watchdog): ${effectiveTimeoutMs / 1000}s`);

    const timer = setTimeout(() => {
      if (dataTimeoutTimersRef.current[deviceKey] !== timer) {
        return;
      }
      delete dataTimeoutTimersRef.current[deviceKey];

      const lastDataTime = lastDataReceivedTimePerDevice.current[deviceKey] || lastOnlineTimePerDevice.current[deviceKey] || 0;
      const elapsed = Date.now() - lastDataTime;

      // ── Re-check elapsed against the actual timeout before declaring offline.
      // If new data arrived while this timer was pending (e.g. a late React batch), do NOT mark offline.
      if (elapsed < effectiveTimeoutMs) {
        console.log(`⏳ [${deviceKey}] Timer fired but data arrived ${Math.round(elapsed / 1000)}s ago — rescheduling watchdog.`);
        scheduleDataTopicTimeout(deviceKey);
        return;
      }

      console.warn(`⏰ [${deviceKey}] No /data received for ${Math.round(elapsed / 1000)}s (exceeded ${effectiveTimeoutMs / 1000}s). Marking OFFLINE.`);
      markDeviceOffline(deviceKey);
    }, effectiveTimeoutMs);

    dataTimeoutTimersRef.current[deviceKey] = timer;
  }, [getDeviceTimeout, markDeviceOffline]);

  // ── updateDeviceData (only for sensor data, NOT for status) ──
  const updateDeviceData = useCallback((deviceKey, parsed) => {
    if (pendingRequestsRef.current[deviceKey]) {
      delete pendingRequestsRef.current[deviceKey];
    }

    setDevicesData(prev => {
      const currentData = prev[deviceKey] || {
        sensorData: { ...DEFAULT_SENSOR_DATA },
        actuatorStatus: { ...DEFAULT_ACTUATOR_STATUS },
        cropSettings: { ...DEFAULT_CROP_SETTINGS },
        deviceConfig: { ...DEFAULT_CONFIG },
        timingSettings: { ...DEFAULT_TIMINGS },
        cleanTankStatus: false,
        devices: [],
        deviceStatus: null,
        deviceStatusFlags: getDefaultDeviceStatus(),
        lastUpdated: null,
        lastDataReceived: null,
        hasReceivedData: false,
        isLiveData: false,
        isOnline: false,
      };

      let updatedSensorData = { ...currentData.sensorData };
      let updatedActuatorStatus = { ...currentData.actuatorStatus };
      let updatedDevices = [...currentData.devices];
      let updatedDeviceConfig = currentData.deviceConfig;
      let newDeviceStatus = currentData.deviceStatus;
      let newDeviceStatusFlags = currentData.deviceStatusFlags;
      let hasActuatorUpdate = false;
      let hasConfigUpdate = false;

      for (const [key, value] of Object.entries(parsed)) {
        if (key.startsWith('_')) continue;

        if (['ambientTemperature', 'ambientHumidity', 'waterTemperature',
          'co2Level', 'ecValue', 'phValue', 'waterLevel', 'lightLevel', 'ppfd', 'ppfdValue',
          'soilMoisture', 'cropId', 'sensorFaultStatus', 'SensFlt', 'sensFlt'].includes(key)) {
          updatedSensorData[key] = value;
        }

        if (key === 'deviceStatus') {
          newDeviceStatus = value;
          updatedSensorData.deviceStatus = value;

          const flags = parseDeviceStatus(value);
          newDeviceStatusFlags = flags;

          const bitmaskActuators = {
            water_pump: flags.waterPump,
            water_ILvalve: flags.inletValve,
            water_OLvalve: flags.outletValve,
            nutrient_pump: flags.nutrientPump,
            ac_stat: flags.acStatus,
            led: flags.ledStatus !== undefined ? flags.ledStatus : flags.dimmingLevel > 0,
            buzzer: flags.buzzer,
            dimming: flags.dimmingLevel,
          };

          for (const [actKey, actValue] of Object.entries(bitmaskActuators)) {
            if (updatedActuatorStatus[actKey] !== actValue) {
              updatedActuatorStatus[actKey] = actValue;
              updatedSensorData[actKey] = actValue;
              hasActuatorUpdate = true;
            }
          }

          const firmwareAutoMode = flags.mode;
          const currentAutoMode = currentData.deviceConfig?.auto_mode;
          if (firmwareAutoMode !== null && firmwareAutoMode !== undefined && firmwareAutoMode !== currentAutoMode) {
            console.log(`🔄 [${deviceKey}] Syncing deviceConfig.auto_mode: ${currentAutoMode} → ${firmwareAutoMode}`);
            const now = new Date();
            updatedDeviceConfig = { ...currentData.deviceConfig, auto_mode: firmwareAutoMode, lastUpdated: now };
            hasConfigUpdate = true;
          }

          const firmwareBypaslvl = flags.bypaslvl;
          const currentBypaslvl = currentData.deviceConfig?.bypaslvl;
          if (firmwareBypaslvl !== null && firmwareBypaslvl !== undefined && firmwareBypaslvl !== currentBypaslvl) {
            console.log(`🔄 [${deviceKey}] Syncing deviceConfig.bypaslvl from DevStat Bit 23: ${currentBypaslvl} → ${firmwareBypaslvl}`);
            const now = new Date();
            updatedDeviceConfig = { ...currentData.deviceConfig, ...updatedDeviceConfig, bypaslvl: firmwareBypaslvl, lastUpdated: now };
            hasConfigUpdate = true;
          }
        }

        if (key === 'deviceStatusFlags') {
          newDeviceStatusFlags = value;
        }

        if (key === 'eventMask' || key === 'EventMask') {
          updatedSensorData.eventMask = value;
          const eventFlags = parseEventMask(value);
          updatedSensorData.eventMaskFlags = eventFlags;

          // Event mask gives immediate actuator transitions on published commands
          if (eventFlags.waterPump !== null) {
            updatedActuatorStatus.water_pump = eventFlags.waterPump;
            updatedSensorData.water_pump = eventFlags.waterPump;
            hasActuatorUpdate = true;
          }
          if (eventFlags.nutrientPump !== null) {
            updatedActuatorStatus.nutrient_pump = eventFlags.nutrientPump;
            updatedSensorData.nutrient_pump = eventFlags.nutrientPump;
            hasActuatorUpdate = true;
          }
          if (eventFlags.inletValve !== null) {
            updatedActuatorStatus.water_ILvalve = eventFlags.inletValve;
            updatedSensorData.water_ILvalve = eventFlags.inletValve;
            hasActuatorUpdate = true;
          }
          if (eventFlags.outletValve !== null) {
            updatedActuatorStatus.water_OLvalve = eventFlags.outletValve;
            updatedSensorData.water_OLvalve = eventFlags.outletValve;
            hasActuatorUpdate = true;
          }
          if (eventFlags.ledStatus !== null) {
            updatedActuatorStatus.led = eventFlags.ledStatus;
            updatedSensorData.led = eventFlags.ledStatus;
            hasActuatorUpdate = true;
          }
          if (eventFlags.acStatus !== null) {
            updatedActuatorStatus.ac_stat = eventFlags.acStatus;
            updatedSensorData.ac_stat = eventFlags.acStatus;
            hasActuatorUpdate = true;
          }
          if (eventFlags.mode !== null) {
            const currentAutoMode = currentData.deviceConfig?.auto_mode;
            if (eventFlags.mode !== currentAutoMode) {
              const now = new Date();
              updatedDeviceConfig = { ...currentData.deviceConfig, auto_mode: eventFlags.mode, lastUpdated: now };
              hasConfigUpdate = true;
            }
          }
        }

        if (['SensFlt', 'sensFlt', 'sensorFaultStatus'].includes(key)) {
          const faultInfo = parseSensorFaults(value);
          updatedSensorData.sensorFaults = faultInfo;
          updatedSensorData.cleanTankState = faultInfo.cleanTank;
          if (faultInfo.cleanTank) {
            updatedSensorData.cleanTank = faultInfo.cleanTank.isActive;
          }
        }

        if (['water_pump', 'water_ILvalve', 'water_OLvalve',
          'nutrient_pump', 'ac_stat'].includes(key)) {
          updatedActuatorStatus[key] = value;
          updatedSensorData[key] = value;
          hasActuatorUpdate = true;
        }

        if (['water_pump_on_time', 'water_pump_interval',
          'nutrient_pump_duration', 'nutrient_pump_on_time'].includes(key)) {
          updatedActuatorStatus[key] = value;
          hasActuatorUpdate = true;
        }

        if (key === 'bypaslvl' || key === 'bypas_lvl') {
          const boolVal = Boolean(value);
          if (currentData.deviceConfig?.bypaslvl !== boolVal) {
            const now = new Date();
            updatedDeviceConfig = { ...currentData.deviceConfig, bypaslvl: boolVal, lastUpdated: now };
            hasConfigUpdate = true;
          }
        }
      }

      if (updatedSensorData.lightLevel !== undefined && updatedSensorData.lightLevel !== null) {
        if (updatedSensorData.ppfd === undefined || updatedSensorData.ppfd === null) {
          const rawLux = Number(updatedSensorData.lightLevel);
          if (!isNaN(rawLux)) {
            const calculated = rawLux / 60;
            updatedSensorData.ppfd = calculated >= 10 ? Math.round(calculated) : Number(calculated.toFixed(1));
          }
        }
      }

      const now = new Date();
      updatedSensorData.lastUpdated = now;
      updatedActuatorStatus.lastUpdated = now;

      if (hasActuatorUpdate) {
        updatedDevices = Object.entries(updatedActuatorStatus)
          .filter(([key]) => key in DEVICE_CONFIG && key !== 'lastUpdated')
          .map(([key, value]) => {
            const cfg = DEVICE_CONFIG[key];
            return {
              id: key,
              n: key,
              vb: value || false,
              displayName: cfg.displayName,
              icon: cfg.icon,
              description: cfg.description,
              category: cfg.category,
            };
          });
      }

      return {
        ...prev,
        [deviceKey]: {
          ...currentData,
          sensorData: updatedSensorData,
          actuatorStatus: updatedActuatorStatus,
          devices: updatedDevices,
          deviceConfig: hasConfigUpdate ? updatedDeviceConfig : currentData.deviceConfig,
          deviceStatus: newDeviceStatus,
          deviceStatusFlags: newDeviceStatusFlags,
          lastUpdated: now,
          lastDataReceived: Date.now(),
          hasReceivedData: true,
          isLiveData: true,
          isOnline: newDeviceStatusFlags?.online || false,
        }
      };
    });
  }, []);

  // ── updateLegacyState ──
  const updateLegacyState = useCallback((parsed) => {
    setSensorData(prev => {
      const updatedSensorData = { ...prev };
      let hasSensorUpdate = false;
      let hasActuatorUpdate = false;
      let newDeviceStatusLocal = null;
      let newDeviceStatusFlagsLocal = null;

      for (const [key, value] of Object.entries(parsed)) {
        if (key.startsWith('_')) continue;

        if (['ambientTemperature', 'ambientHumidity', 'waterTemperature',
          'co2Level', 'ecValue', 'phValue', 'waterLevel', 'lightLevel', 'ppfd', 'ppfdValue',
          'soilMoisture', 'cropId', 'sensorFaultStatus', 'SensFlt', 'sensFlt'].includes(key)) {
          updatedSensorData[key] = value;
          hasSensorUpdate = true;
        }

        if (key === 'deviceStatus') {
          newDeviceStatusLocal = value;
          updatedSensorData.deviceStatus = value;
          hasSensorUpdate = true;

          const flags = parseDeviceStatus(value);
          newDeviceStatusFlagsLocal = flags;

          updatedSensorData.water_pump = flags.waterPump;
          updatedSensorData.water_ILvalve = flags.inletValve;
          updatedSensorData.water_OLvalve = flags.outletValve;
          updatedSensorData.nutrient_pump = flags.nutrientPump;
          updatedSensorData.ac_stat = flags.acStatus;
          updatedSensorData.led = flags.ledStatus !== undefined ? flags.ledStatus : flags.dimmingLevel > 0;
          updatedSensorData.buzzer = flags.buzzer;
          hasActuatorUpdate = true;
        }

        if (key === 'deviceStatusFlags') {
          newDeviceStatusFlagsLocal = value;
          updatedSensorData.deviceStatusFlags = value;
          hasSensorUpdate = true;
        }

        if (key === 'eventMask' || key === 'EventMask') {
          updatedSensorData.eventMask = value;
          const eventFlags = parseEventMask(value);
          updatedSensorData.eventMaskFlags = eventFlags;

          if (eventFlags.waterPump !== null) {
            updatedSensorData.water_pump = eventFlags.waterPump;
            hasActuatorUpdate = true;
          }
          if (eventFlags.nutrientPump !== null) {
            updatedSensorData.nutrient_pump = eventFlags.nutrientPump;
            hasActuatorUpdate = true;
          }
          if (eventFlags.inletValve !== null) {
            updatedSensorData.water_ILvalve = eventFlags.inletValve;
            hasActuatorUpdate = true;
          }
          if (eventFlags.outletValve !== null) {
            updatedSensorData.water_OLvalve = eventFlags.outletValve;
            hasActuatorUpdate = true;
          }
          if (eventFlags.ledStatus !== null) {
            updatedSensorData.led = eventFlags.ledStatus;
            hasActuatorUpdate = true;
          }
          if (eventFlags.acStatus !== null) {
            updatedSensorData.ac_stat = eventFlags.acStatus;
            hasActuatorUpdate = true;
          }
          hasSensorUpdate = true;
        }

        if (['SensFlt', 'sensFlt', 'sensorFaultStatus'].includes(key)) {
          const faultInfo = parseSensorFaults(value);
          updatedSensorData.sensorFaults = faultInfo;
          updatedSensorData.cleanTankState = faultInfo.cleanTank;
          if (faultInfo.cleanTank) {
            updatedSensorData.cleanTank = faultInfo.cleanTank.isActive;
          }
          hasSensorUpdate = true;
        }

        if (['water_pump', 'water_ILvalve', 'water_OLvalve',
          'nutrient_pump', 'ac_stat', 'led', 'dimming', 'buzzer'].includes(key)) {
          updatedSensorData[key] = value;
          hasActuatorUpdate = true;
          hasSensorUpdate = true;
        }

        if (['water_pump_on_time', 'water_pump_interval',
          'nutrient_pump_duration', 'nutrient_pump_on_time'].includes(key)) {
          hasActuatorUpdate = true;
          hasSensorUpdate = true;
        }
      }

      if (updatedSensorData.lightLevel !== undefined && updatedSensorData.lightLevel !== null) {
        if (updatedSensorData.ppfd === undefined || updatedSensorData.ppfd === null) {
          const rawLux = Number(updatedSensorData.lightLevel);
          if (!isNaN(rawLux)) {
            const calculated = rawLux / 60;
            updatedSensorData.ppfd = calculated >= 10 ? Math.round(calculated) : Number(calculated.toFixed(1));
            hasSensorUpdate = true;
          }
        }
      }

      if (hasSensorUpdate) {
        updatedSensorData.lastUpdated = new Date();
      }

      if (newDeviceStatusFlagsLocal) {
        setDeviceStatusFlags(newDeviceStatusFlagsLocal);

        if (newDeviceStatusFlagsLocal.mode !== null && newDeviceStatusFlagsLocal.mode !== undefined) {
          setDeviceConfig(prev => {
            if (prev.auto_mode !== newDeviceStatusFlagsLocal.mode) {
              console.log(`🔄 Syncing deviceConfig.auto_mode from firmware: ${prev.auto_mode} → ${newDeviceStatusFlagsLocal.mode}`);
              return { ...prev, auto_mode: newDeviceStatusFlagsLocal.mode, lastUpdated: new Date() };
            }
            return prev;
          });
        }
      }
      if (newDeviceStatusLocal !== null) {
        setDeviceStatus(newDeviceStatusLocal);
      }

      if (hasActuatorUpdate) {
        setActuatorStatus(prevAct => {
          const updatedActuator = { ...prevAct };
          const actuatorKeys = ['water_pump', 'water_ILvalve', 'water_OLvalve',
            'nutrient_pump', 'ac_stat', 'led', 'dimming', 'buzzer'];
          for (const key of actuatorKeys) {
            if (updatedSensorData[key] !== undefined) {
              updatedActuator[key] = updatedSensorData[key];
            }
          }
          const timingKeys = ['water_pump_on_time', 'water_pump_interval',
            'nutrient_pump_duration', 'nutrient_pump_on_time'];
          for (const key of timingKeys) {
            if (updatedSensorData[key] !== undefined) {
              updatedActuator[key] = updatedSensorData[key];
            }
          }
          updatedActuator.lastUpdated = new Date();
          return updatedActuator;
        });
      }

      return updatedSensorData;
    });
  }, []);

  // ── requestDeviceStatus ──
  const requestDeviceStatus = useCallback(async (deviceKey, isInitialLoad = false) => {
    if (!deviceKey) {
      console.log("⚠️ No device key provided");
      return false;
    }

    if (!isNetworkAvailable && !isNetworkAvailableRef.current) {
      console.log(`⏸️ No network - skipping status request for ${deviceKey}`);
      return false;
    }

    if (!isMqttConnected()) {
      console.log(`⚠️ MQTT not connected - cannot request ${deviceKey}`);
      return false;
    }

    if (statusCheckLockRef.current[deviceKey] || statusResponseTimersRef.current[deviceKey]) {
      console.log(`⏳ Already waiting for GET_STATUS response from ${deviceKey}, skipping duplicate`);
      return true;
    }

    console.log(`📤 ${deviceKey}: Sending GET_STATUS`);

    statusCheckLockRef.current[deviceKey] = true;

    const requestId = generateRequestId();
    const topic = `/messages/${deviceKey}/get_stat`;
    const payload = buildGetStatusPayload(requestId);

    pendingRequestIds.current[deviceKey] = requestId;

    console.log(`📤 GET_STATUS sent to ${deviceKey} | Request: ${requestId}`);

    try {
      const success = await publishWithRetry(topic, payload, 2);

      if (!success) {
        console.log(`⚠️ GET_STATUS publish failed for ${deviceKey}`);
        delete pendingRequestIds.current[deviceKey];
        delete statusCheckLockRef.current[deviceKey];
        return false;
      }

      console.log(`⏳ [${deviceKey}] Started Timer 1 (Status Watchdog): waiting up to ${GET_STATUS_RESPONSE_TIMEOUT / 1000}s for /get_stat response`);

      const responseTimer = setTimeout(() => {
        if (statusResponseTimersRef.current[deviceKey] !== responseTimer) {
          console.log(`⏰ Timer 1 for ${deviceKey} already cleared, ignoring timeout`);
          return;
        }

        delete statusResponseTimersRef.current[deviceKey];
        delete pendingRequestIds.current[deviceKey];
        delete statusCheckLockRef.current[deviceKey];

        // Safety check: If device recently published live data, do NOT mark offline
        const lastDataTime = lastDataReceivedTimePerDevice.current[deviceKey] || lastOnlineTimePerDevice.current[deviceKey] || 0;
        const elapsedSinceData = Date.now() - lastDataTime;
        const effectiveTimeout = getDeviceTimeout(deviceKey);
        if (lastDataTime > 0 && elapsedSinceData < effectiveTimeout) {
          console.log(`⏳ [${deviceKey}] GET_STATUS had no response, but live /data was received ${Math.round(elapsedSinceData / 1000)}s ago. Keeping ONLINE.`);
          return;
        }

        console.log(`❌ [${deviceKey}] No response to GET_STATUS within ${GET_STATUS_RESPONSE_TIMEOUT / 1000}s and no recent /data. Marking OFFLINE.`);
        // Mark offline on timeout
        markDeviceOffline(deviceKey);
      }, GET_STATUS_RESPONSE_TIMEOUT);

      statusResponseTimersRef.current[deviceKey] = responseTimer;
      return true;
    } catch (error) {
      console.error(`❌ Failed to send GET_STATUS to ${deviceKey}:`, error);
      delete pendingRequestIds.current[deviceKey];
      delete statusCheckLockRef.current[deviceKey];
      return false;
    }
  }, [isNetworkAvailable, markDeviceOffline]);

  // ── getDeviceStatusOnce ──
  const getDeviceStatusOnce = useCallback(async (deviceKey, forceRefresh = false, isInitialLoad = false) => {
    if (!deviceKey) {
      console.log("⚠️ No device key provided");
      return { success: false, data: null, fromCache: false };
    }

    // ── Check if app is in background ──
    if (appStateRef.current === "background") {
      console.log(`⏸️ ${deviceKey}: App in background, skipping request`);
      return { success: true, data: devicesDataRef.current[deviceKey] || null, fromCache: true, skipped: true };
    }

    // ── Wait for resume to complete ──
    if (appResumeProcessingRef.current) {
      console.log(`⏳ ${deviceKey}: Resume already in progress, waiting...`);
      let attempts = 0;
      while (appResumeProcessingRef.current && attempts < MAX_RESUME_WAIT_ATTEMPTS) {
        await new Promise(resolve => setTimeout(resolve, 100));
        attempts++;
      }
      if (appResumeProcessingRef.current) {
        console.log(`⚠️ ${deviceKey}: Resume still processing after ${MAX_RESUME_WAIT_ATTEMPTS * 100}ms, proceeding anyway`);
      }
    }

    if (statusCheckLockRef.current[deviceKey]) {
      console.log(`⏳ ${deviceKey}: GET_STATUS already in flight, skipping`);
      return {
        success: true,
        data: devicesDataRef.current[deviceKey] || null,
        fromCache: true,
        skipped: true,
      };
    }

    if (pendingRequestsRef.current[deviceKey]) {
      console.log(`⏳ ${deviceKey}: Waiting for pending request...`);
      try {
        const result = await pendingRequestsRef.current[deviceKey];
        return { ...result, fromCache: false };
      } catch (error) {
        console.log(`❌ ${deviceKey}: Pending request failed:`, error);
        delete pendingRequestsRef.current[deviceKey];
      }
    }

    const lastRequestTime = lastRequestTimeRef.current[deviceKey] || 0;
    const timeSinceLastRequest = Date.now() - lastRequestTime;

    // Prevent duplicate requests within 3 seconds even if forceRefresh is true
    if (timeSinceLastRequest < 3000) {
      console.log(`⏸️ ${deviceKey}: Request throttled (${Math.round(timeSinceLastRequest / 1000)}s since last)`);
      const cachedData = devicesDataRef.current[deviceKey];
      return {
        success: true,
        data: cachedData || null,
        fromCache: true,
      };
    }

    if (timeSinceLastRequest < 5000 && !forceRefresh) {
      console.log(`⏸️ ${deviceKey}: Request throttled (${Math.round(timeSinceLastRequest / 1000)}s since last)`);
      const cachedData = devicesDataRef.current[deviceKey];
      if (cachedData?.hasReceivedData) {
        return {
          success: true,
          data: cachedData,
          fromCache: true,
        };
      }
    }

    lastRequestTimeRef.current[deviceKey] = Date.now();

    console.log(`📤 ${deviceKey}: Sending GET_STATUS (forceRefresh: ${forceRefresh}, isInitialLoad: ${isInitialLoad})`);

    // Set initial load status
    if (isInitialLoad) {
      setDeviceInitialLoadStatus(prev => ({
        ...prev,
        [deviceKey]: true
      }));
      setDeviceInitialLoadComplete(prev => ({
        ...prev,
        [deviceKey]: false
      }));
      if (deviceKey === selectedExternalKeyRef.current) {
        setConnectionState('connecting');
      }
    }

    const requestPromise = (async () => {
      try {
        lastRequestTimeRef.current[deviceKey] = Date.now();

        const success = await requestDeviceStatus(deviceKey, isInitialLoad);

        // Wait for response
        await new Promise(resolve => setTimeout(resolve, 1000));

        const updatedData = devicesDataRef.current[deviceKey];

        if (isInitialLoad) {
          setDeviceInitialLoadStatus(prev => ({
            ...prev,
            [deviceKey]: false
          }));
        }

        return {
          success,
          data: updatedData,
          fromCache: false,
        };
      } catch (error) {
        console.error(`❌ ${deviceKey}: Request failed:`, error);

        if (isInitialLoad) {
          setDeviceInitialLoadStatus(prev => ({
            ...prev,
            [deviceKey]: false
          }));
          setDeviceInitialLoadComplete(prev => ({
            ...prev,
            [deviceKey]: true
          }));
        }

        throw error;
      } finally {
        delete pendingRequestsRef.current[deviceKey];
      }
    })();

    pendingRequestsRef.current[deviceKey] = requestPromise;

    try {
      const result = await requestPromise;
      return result;
    } catch (error) {
      console.error(`❌ ${deviceKey}: Request failed:`, error);
      return { success: false, data: null, fromCache: false, error };
    }
  }, [requestDeviceStatus]);

  // ── getAllDevicesStatusOnce ──
  const getAllDevicesStatusOnce = useCallback(async (forceRefresh = false, isInitialLoad = false) => {
    const devices = availableDevicesRef.current || [];
    if (!devices.length) {
      console.log("⚠️ No devices available for status check");
      return { success: false, results: [] };
    }

    console.log(`📡 Getting status for ${devices.length} devices (forceRefresh: ${forceRefresh}, isInitialLoad: ${isInitialLoad})`);

    const devicesToCheck = devices.filter(device => {
      const deviceKey = device.external_key;
      if (!deviceKey) return false;
      if (statusCheckLockRef.current[deviceKey]) return false;
      // Skip devices that are already confirmed online when not forceRefresh
      if (!forceRefresh && deviceOnlineStatusRef.current[deviceKey] === true) {
        return false;
      }
      return true;
    });

    if (devicesToCheck.length === 0) {
      console.log("✅ All devices already have pending checks");
      return {
        success: true, results: devices.map(d => ({
          deviceKey: d.external_key,
          fromCache: true,
          success: true,
          data: devicesDataRef.current[d.external_key]
        }))
      };
    }

    const BATCH_SIZE = 3;
    const results = [];

    for (let i = 0; i < devicesToCheck.length; i += BATCH_SIZE) {
      const batch = devicesToCheck.slice(i, i + BATCH_SIZE);
      const batchResults = await Promise.allSettled(
        batch.map(device => getDeviceStatusOnce(device.external_key, forceRefresh, isInitialLoad))
      );
      results.push(...batchResults);
    }

    return {
      success: true,
      results: results.map((result, index) => ({
        ...result,
        deviceKey: devicesToCheck[index]?.external_key
      }))
    };
  }, [getDeviceStatusOnce]);

  // ── Register live-data listener (fires on every processed MQTT message) ──
  const subscribeToLiveData = useCallback((callback) => {
    if (typeof callback !== "function") return () => { };
    liveDataSubscribersRef.current.add(callback);
    console.log(`📡 Subscribed live-data listener (${liveDataSubscribersRef.current.size} total)`);
    return () => {
      liveDataSubscribersRef.current.delete(callback);
      console.log(`📡 Unsubscribed live-data listener (${liveDataSubscribersRef.current.size} total)`);
    };
  }, []);

  // ── UNIFIED: Process device data ──
  const processDeviceData = useCallback((deviceKey, parsed, isStatusResponse) => {
    if (!deviceKey || !parsed || Object.keys(parsed).length === 0) {
      console.log(`⚠️ Empty data for ${deviceKey}, skipping`);
      return;
    }

    clearAllTimersForDevice(deviceKey);

    const source = isStatusResponse ? 'STATUS' : 'DATA';
    const now = Date.now();
    lastOnlineTimePerDevice.current[deviceKey] = now;

    if (!isStatusResponse) {
      lastDataReceivedTimePerDevice.current[deviceKey] = now;
    }

    // ── Rich structured log ──────────────────────────────────────────────────
    try {
      const ts = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const sep = '─'.repeat(44);

      // Resolve flags (may come from bitmask or pre-parsed object)
      let flags = null;
      if (typeof parsed.deviceStatus === 'number') {
        flags = parseDeviceStatus(parsed.deviceStatus);
      } else if (parsed.deviceStatusFlags && typeof parsed.deviceStatusFlags === 'object') {
        flags = parsed.deviceStatusFlags;
      }

      // ── Sensors ──
      const sensorLines = [];
      if (parsed.ambientTemperature !== undefined) sensorLines.push(`  🌡  Ambient Temp   : ${parsed.ambientTemperature} °C`);
      if (parsed.ambientHumidity !== undefined) sensorLines.push(`  💧  Ambient Humid  : ${parsed.ambientHumidity} %`);
      if (parsed.waterTemperature !== undefined) sensorLines.push(`  🌊  Water Temp     : ${parsed.waterTemperature} °C`);
      if (parsed.co2Level !== undefined) sensorLines.push(`  🌿  CO₂ Level      : ${parsed.co2Level} ppm`);
      if (parsed.ecValue !== undefined) sensorLines.push(`  ⚡  EC Value       : ${parsed.ecValue} mS/cm`);
      if (parsed.phValue !== undefined) sensorLines.push(`  🧪  pH Value       : ${parsed.phValue}`);
      if (parsed.waterLevel !== undefined) sensorLines.push(`  📏  Water Level    : ${parsed.waterLevel} %`);
      if (parsed.lightLevel !== undefined) sensorLines.push(`  ☀️   Light Level    : ${parsed.lightLevel} lux`);
      if (parsed.soilMoisture !== undefined) sensorLines.push(`  🌱  Soil Moisture  : ${parsed.soilMoisture} %`);
      if (parsed.cropId !== undefined) sensorLines.push(`  🌾  Crop ID        : ${parsed.cropId}`);

      // ── Actuators (from flags or direct keys) ──
      const act = {
        waterPump: flags ? flags.waterPump : parsed.water_pump,
        inletValve: flags ? flags.inletValve : parsed.water_ILvalve,
        outletValve: flags ? flags.outletValve : parsed.water_OLvalve,
        nutrientPump: flags ? flags.nutrientPump : parsed.nutrient_pump,
        acStatus: flags ? flags.acStatus : parsed.ac_stat,
        led: flags ? (flags.ledStatus !== undefined ? flags.ledStatus : flags.led) : parsed.led,
        buzzer: flags ? flags.buzzer : parsed.buzzer,
      };
      const on = (v) => v === true ? '🟢 ON ' : v === false ? '🔴 OFF' : '⚪ --';
      const actuatorLines = [];
      if (act.waterPump !== undefined) actuatorLines.push(`  💧  Water Pump        : ${on(act.waterPump)}`);
      if (act.nutrientPump !== undefined) actuatorLines.push(`  🌿  Nutrient Pump     : ${on(act.nutrientPump)}`);
      if (act.inletValve !== undefined) actuatorLines.push(`  ⬇️   Inlet Valve       : ${on(act.inletValve)}`);
      if (act.outletValve !== undefined) actuatorLines.push(`  ⬆️   Outlet Valve      : ${on(act.outletValve)}`);
      if (act.acStatus !== undefined) actuatorLines.push(`  ❄️   AC Status         : ${on(act.acStatus)}`);
      if (act.led !== undefined) actuatorLines.push(`  💡  LED Light (Bit 16): ${on(act.led)}`);
      if (act.buzzer !== undefined) actuatorLines.push(`  🔔  Buzzer (Bit 24)   : ${on(act.buzzer)}`);

      // ── Faults / Alerts ──
      const alertLines = [];
      if (flags) {
        if (flags.buzzer) alertLines.push(`  🔔  Buzzer         : ACTIVE`);
        if (flags.tankLow) alertLines.push(`  ⬇️   Tank           : LOW`);
        if (flags.tankHigh) alertLines.push(`  ⬆️   Tank           : HIGH`);
        if (flags.ecHigh) alertLines.push(`  ⬆️   EC             : HIGH`);
        if (flags.ecLow) alertLines.push(`  ⬇️   EC             : LOW`);
        if (flags.phHigh) alertLines.push(`  ⬆️   pH             : HIGH`);
        if (flags.phLow) alertLines.push(`  ⬇️   pH             : LOW`);
        if (flags.co2High) alertLines.push(`  ⬆️   CO₂            : HIGH`);
        if (flags.co2Low) alertLines.push(`  ⬇️   CO₂            : LOW`);
        if (flags.luxHigh) alertLines.push(`  ⬆️   Light          : HIGH`);
        if (flags.luxLow) alertLines.push(`  ⬇️   Light          : LOW`);
        if (flags.airTempHigh) alertLines.push(`  ⬆️   Air Temp       : HIGH`);
        if (flags.airTempLow) alertLines.push(`  ⬇️   Air Temp       : LOW`);
        if (flags.humidityHigh) alertLines.push(`  ⬆️   Humidity       : HIGH`);
        if (flags.humidityLow) alertLines.push(`  ⬇️   Humidity       : LOW`);
        if (flags.waterTempHigh) alertLines.push(`  ⬆️   Water Temp     : HIGH`);
        if (flags.waterTempLow) alertLines.push(`  ⬇️   Water Temp     : LOW`);

        // ── Detailed sensor fault breakdown ────────────────────────────────
        if (flags.sensorFault) {
          alertLines.push(`  🚨  SENSOR FAULT BIT SET — individual sensor check:`);

          // Helper: returns ✅ OK or 🚨 FAULT(reason)
          const chk = (label, val, min, max) => {
            if (val === null || val === undefined || isNaN(val)) {
              return `  🚨  ${label.padEnd(20)}: FAULT  (null / no reading)`;
            }
            if (val < min || val > max) {
              return `  🚨  ${label.padEnd(20)}: FAULT  (${val}  — valid ${min}–${max})`;
            }
            return `  ✅  ${label.padEnd(20)}: OK     (${val})`;
          };

          alertLines.push(chk('Ambient Temp', parsed.ambientTemperature, -10, 60));
          alertLines.push(chk('Ambient Humidity', parsed.ambientHumidity, 0, 100));
          alertLines.push(chk('Water Temp', parsed.waterTemperature, -5, 50));
          alertLines.push(chk('CO₂ Level', parsed.co2Level, 0, 5000));
          alertLines.push(chk('EC Value', parsed.ecValue, 0, 8000));
          alertLines.push(chk('pH Value', parsed.phValue, 0, 14));
          alertLines.push(chk('Water Level', parsed.waterLevel, 0, 100));
          alertLines.push(chk('Light Level', parsed.lightLevel, 0, 200000));
        }

        // ── SensFlt bitmask breakdown from firmware Sensor_Fault_t ─────────
        const sensFltVal = typeof parsed.SensFlt === 'number'
          ? parsed.SensFlt
          : (typeof parsed.sensorFaultStatus === 'number' ? parsed.sensorFaultStatus : null);
        if (sensFltVal !== null) {
          alertLines.push(`  ⚡  SensFlt Bitmask   : ${sensFltVal} (0x${sensFltVal.toString(16).toUpperCase()})`);
          const cleanTankState = parseCleanTankState(sensFltVal);
          alertLines.push(`  🚰  Tank Cleaning     : ${cleanTankState.label} (Code: ${cleanTankState.code})`);

          const SENSOR_BITS_LOG = [
            { bit: 0x01, name: 'CO₂' },
            { bit: 0x02, name: 'Water Level' },
            { bit: 0x04, name: 'Light Level' },
            { bit: 0x08, name: 'EC Value' },
            { bit: 0x10, name: 'pH Value' },
            { bit: 0x20, name: 'Water Temp' },
            { bit: 0x40, name: 'Ambient Temp' },
            { bit: 0x80, name: 'Ambient Humid' },
          ];
          SENSOR_BITS_LOG.forEach(({ bit, name }) => {
            const hasFault = (sensFltVal & bit) !== 0;
            alertLines.push(`  ${hasFault ? '🚨' : '✅'}  ${name.padEnd(16)}: ${hasFault ? 'FAULT' : 'OK'}`);
          });
        }

        // ── EventMask breakdown from EventBits_t ────────────────────────────
        const emVal = typeof parsed.eventMask === 'number'
          ? parsed.eventMask
          : (typeof parsed.EventMask === 'number' ? parsed.EventMask : null);
        if (emVal !== null) {
          const parsedEm = parseEventMask(emVal);
          alertLines.push(`  🔔  EventMask         : ${emVal} (0x${emVal.toString(16).toUpperCase()})`);
          if (parsedEm.activeEvents.length > 0) {
            alertLines.push(`      Events            : ${parsedEm.activeEvents.join(' | ')}`);
          }
        }
        // ────────────────────────────────────────────────────────────────────
      }

      // ── Mode + dimming ──
      const modeStr = flags ? (flags.mode ? '🤖 AUTO' : '🔧 MANUAL') : '—';
      const dimmStr = flags ? `${flags.dimmingLevel}%` : '—';
      const onlineStr = flags ? (flags.online ? '🟢 Online' : '🔴 Offline') : '—';
      const rawHex = flags ? `0x${(flags.rawStatus >>> 0).toString(16).toUpperCase().padStart(8, '0')}` : '—';

      console.log(`\n╔══════════════════════════════════════════════╗`);
      console.log(`║  📡 MQTT ${source.padEnd(8)} │ ${ts}        ║`);
      console.log(`║  🔑 Device: ${deviceKey.padEnd(32)} ║`);
      console.log(`╠══════════════════════════════════════════════╣`);

      if (sensorLines.length) {
        console.log(`║ SENSORS                                      ║`);
        sensorLines.forEach(l => console.log(l));
      }
      if (actuatorLines.length) {
        console.log(`║ ACTUATORS                                    ║`);
        actuatorLines.forEach(l => console.log(l));
      }
      if (alertLines.length) {
        console.log(`║ ⚠️  ALERTS / FAULTS                           ║`);
        alertLines.forEach(l => console.log(l));
      } else if (flags) {
        console.log(`║ ✅ No active alerts                           ║`);
      }

      if (flags) {
        console.log(`║ SYSTEM                                       ║`);
        console.log(`  🔘  Mode          : ${modeStr}`);
        console.log(`  💡  LED (Bit 16)  : ${flags.ledStatus ? '🟢 ON' : '🔴 OFF'}`);
        console.log(`  🔆  Dimming Level : ${dimmStr}`);
        console.log(`  🌐  Status        : ${onlineStr}`);
        console.log(`  🔢  Raw Bitmask   : ${rawHex} (${flags.rawStatus})`);
      }

      console.log(`╚══════════════════════════════════════════════╝\n`);
    } catch (logError) {
      // Never let logging crash the message pipeline
      console.warn('⚠️ Structured log error:', logError?.message);
    }
    // ────────────────────────────────────────────────────────────────────────

    // Update sensor data
    updateDeviceData(deviceKey, parsed);

    // Any live message (data OR status response) proves the device is
    // online — mark it online so the UI never gets stuck on "Connecting..."
    markDeviceOnline(deviceKey, true);
    clearStatusResponseTimer(deviceKey);
    delete pendingRequestIds.current[deviceKey];
    delete statusCheckLockRef.current[deviceKey];

    // Record last data received timestamp and schedule Timer 2 (Data Watchdog: 3 min interval + 2 min buffer)
    lastDataReceivedTimePerDevice.current[deviceKey] = Date.now();
    scheduleDataTopicTimeout(deviceKey);

    let isOnline = false;
    if (parsed.deviceStatus !== undefined && parsed.deviceStatus !== null) {
      const flags = parseDeviceStatus(parsed.deviceStatus);
      isOnline = flags.online;
    }
    if (!isOnline && parsed.deviceStatusFlags && parsed.deviceStatusFlags.online !== undefined) {
      isOnline = parsed.deviceStatusFlags.online;
    }

    const currentSelectedKey = selectedExternalKeyRef.current || externalKeyRef.current || selectedExternalKey || externalKey;
    const isSelected = !currentSelectedKey ||
      currentSelectedKey === deviceKey ||
      (typeof currentSelectedKey === 'string' && typeof deviceKey === 'string' && currentSelectedKey.toLowerCase() === deviceKey.toLowerCase());

    if (isSelected) {
      // ✅ FIX 2: updateDeviceData already synced auto_mode inside devicesData.
      // updateLegacyState duplicates the sync into the flat sensorData/deviceConfig
      // state, which causes SystemModeContext to fire twice with potentially
      // different values → mode flicker.  We still call updateLegacyState for
      // everything EXCEPT the auto_mode / deviceConfig sync — we neutralise that
      // by stripping the deviceStatus bitmask that carries the mode bit before
      // passing to legacy state, so only pure sensor & actuator values go through.
      let resolvedFlags = null;
      if (parsed.deviceStatus !== undefined && parsed.deviceStatus !== null) {
        resolvedFlags = parseDeviceStatus(parsed.deviceStatus);
        setDeviceStatus(parsed.deviceStatus);
        setDeviceStatusFlags(resolvedFlags);

        if (resolvedFlags.mode !== null && resolvedFlags.mode !== undefined) {
          setDeviceConfig(prev => {
            if (prev.auto_mode !== resolvedFlags.mode) {
              console.log(`🔄 Syncing flat deviceConfig.auto_mode from device telemetry: ${prev.auto_mode} → ${resolvedFlags.mode}`);
              return { ...prev, auto_mode: resolvedFlags.mode, lastUpdated: new Date() };
            }
            return prev;
          });
        }

        if (resolvedFlags.bypaslvl !== null && resolvedFlags.bypaslvl !== undefined) {
          setDeviceConfig(prev => {
            if (prev.bypaslvl !== resolvedFlags.bypaslvl) {
              console.log(`🔄 Syncing flat deviceConfig.bypaslvl from DevStat Bit 23: ${prev.bypaslvl} → ${resolvedFlags.bypaslvl}`);
              return { ...prev, bypaslvl: resolvedFlags.bypaslvl, lastUpdated: new Date() };
            }
            return prev;
          });
        }
      } else if (parsed.deviceStatusFlags && typeof parsed.deviceStatusFlags === 'object') {
        resolvedFlags = parsed.deviceStatusFlags;
        setDeviceStatusFlags(resolvedFlags);
      }

      const parsedForLegacy = { ...parsed };
      if (resolvedFlags) {
        parsedForLegacy.deviceStatusFlags = resolvedFlags;
        parsedForLegacy.led = resolvedFlags.ledStatus;
        parsedForLegacy.dimming = resolvedFlags.dimmingLevel;
        parsedForLegacy.buzzer = resolvedFlags.buzzer;
      }
      // Remove deviceStatus to prevent duplicate auto_mode sync in updateLegacyState.
      // The flags (waterPump, valves, etc.) are still updated via the bitmask
      // actuator keys that processDeviceData already wrote into devicesData.
      delete parsedForLegacy.deviceStatus;
      updateLegacyState(parsedForLegacy);
      if (isStatusResponse) {
        setConnectionState('online');
        setHasEverBeenOnline(true);
        hasEverBeenOnlineRef.current = true;
      }
      setHasReceivedData(true);
      hasReceivedDataRef.current = true;
      setIsLiveData(true);
    } else {
      console.log(`📊 Data for non-selected device: ${deviceKey}`);
    }

    if (isStatusResponse) {
      delete pendingRequestIds.current[deviceKey];
      delete statusCheckLockRef.current[deviceKey];
    }

    // ── Notify live-data subscribers so screens can build real-time charts ──
    try {
      liveDataSubscribersRef.current.forEach((cb) => {
        try {
          cb({
            deviceKey,
            parsed: { ...parsed },
            receivedAt: now,
            isStatusResponse,
          });
        } catch (listenerError) {
          console.error("❌ Live-data listener error:", listenerError);
        }
      });
    } catch (notifyError) {
      console.error("❌ Error notifying live-data listeners:", notifyError);
    }
  }, [clearAllTimersForDevice, clearStatusResponseTimer, markDeviceOnline, scheduleDataTopicTimeout, updateDeviceData, updateLegacyState]);

  // ── handleDataMessage ──
  const handleDataMessage = useCallback((deviceKey, msgStr) => {
    try {
      lastRequestTimeRef.current[deviceKey] = Date.now();

      // ── PRE-PARSE: Raw data topic message exactly as received from MQTT ──
      console.log(`\n═══════════════════════════════════════════════════════════════`);
      console.log(`📦 [DATA TOPIC - BEFORE PARSE] Device: ${deviceKey}`);
      console.log(`📦 RAW PAYLOAD:`, msgStr);
      console.log(`═══════════════════════════════════════════════════════════════\n`);

      const parsed = parseSenMLToObject(msgStr);

      console.log(`📥 [DATA TOPIC - AFTER PARSE] ${deviceKey} => ${JSON.stringify(parsed)}`);

      processDeviceData(deviceKey, parsed, false);
    } catch (error) {
      console.error(`❌ Error processing data from ${deviceKey}:`, error);
    }
  }, [processDeviceData]);

  // ── handleStatusResponse ──
  const handleStatusResponse = useCallback((deviceKey, msgStr) => {
    try {
      lastRequestTimeRef.current[deviceKey] = Date.now();

      let parsed = {};
      let isJsonResponse = false;

      try {
        const jsonData = JSON.parse(msgStr);
        if (jsonData.cmd === "GET_STATUS" && jsonData.request_id) {
          console.log(`📊 GET_STAT echo from ${deviceKey}:`, jsonData);
          isJsonResponse = true;
          delete pendingRequestIds.current[deviceKey];
          return;
        }
      } catch (e) { }

      if (!isJsonResponse) {
        parsed = parseSenMLToObject(msgStr);

        console.log(`\n════════════════════════════════════════════`);
        console.log(`📥 STATUS RESPONSE from: ${deviceKey}`);
        console.log(`📥 Parsed:`, JSON.stringify(parsed, null, 2));

        const requestId = parsed._requestId || parsed.ReqID;
        const expectedId = pendingRequestIds.current[deviceKey];

        // ✅ FIX 1: Reject stale responses — only process if requestId matches
        // or there is no pending requestId (bare data message on status topic).
        if (requestId && expectedId && requestId !== expectedId) {
          console.log(`⚠️ Stale status response for ${deviceKey}: got ${requestId}, expected ${expectedId}. DISCARDING.`);
          return; // ← drop the stale message, don't update UI
        }

        lastGetStatResponseTime.current[deviceKey] = Date.now();
        processDeviceData(deviceKey, parsed, true);
      }
    } catch (error) {
      console.error(`❌ Error processing status for ${deviceKey}:`, error);
    }
  }, [processDeviceData]);

  // ── handleIncomingMessage ──
  const handleIncomingMessage = useCallback((topic, message) => {
    if (!isMountedRef.current) return;

    const msgStr = message.toString();
    console.log(`📨 Received on ${topic}: ${msgStr.substring(0, 100)}...`);

    // Flexible topic extractor: handles /messages/<deviceKey>/<type> and <deviceKey>/<type>
    const cleanTopic = topic.startsWith('/') ? topic.slice(1) : topic;
    const parts = cleanTopic.split('/');

    let deviceKey = '';
    let topicType = '';

    if (parts.length >= 3 && parts[0] === 'messages') {
      deviceKey = parts[1];
      topicType = parts.slice(2).join('/');
    } else if (parts.length >= 2) {
      deviceKey = parts[0];
      topicType = parts.slice(1).join('/');
    } else {
      return;
    }

    if (topicType === 'status' || topicType === 'get_stat') {
      console.log(`📡 Processing status response for ${deviceKey} (from topic: ${topicType})`);
      handleStatusResponse(deviceKey, msgStr);
      return;
    }

    if (topicType === 'data') {
      console.log(`📊 [DATA TOPIC RAW] ${topic} => ${msgStr}`);
      handleDataMessage(deviceKey, msgStr);
      return;
    }

    if (
      topicType === 'timings' ||
      topicType === 'timing_resp' ||
      topicType === 'timings_resp' ||
      topicType === 'timing_response' ||
      topicType === 'timings_response'
    ) {
      console.log(`⏱️ [TIMING RESPONSE RECEIVED] Topic: ${topic} | Device: ${deviceKey}`);
      console.log(`⏱️ [TIMING RESPONSE PAYLOAD RAW]:`, msgStr);
      try {
        const parsed = JSON.parse(msgStr);
        let updatedTimings = {};

        if (Array.isArray(parsed)) {
          for (const r of parsed) {
            if (r.n && r.v !== undefined) {
              const numVal = Number(r.v);
              updatedTimings[r.n] = numVal;
              if (r.n === 'LLP_DI') updatedTimings['LPP_DI'] = numVal;
              if (r.n === 'LPP_DI') updatedTimings['LLP_DI'] = numVal;
            }
          }
        } else if (parsed && typeof parsed === 'object') {
          const obj = parsed.timings || parsed.data || parsed;
          if (Array.isArray(obj)) {
            for (const r of obj) {
              if (r.n && r.v !== undefined) {
                const numVal = Number(r.v);
                updatedTimings[r.n] = numVal;
                if (r.n === 'LLP_DI') updatedTimings['LPP_DI'] = numVal;
                if (r.n === 'LPP_DI') updatedTimings['LLP_DI'] = numVal;
              }
            }
          } else {
            for (const [k, v] of Object.entries(obj)) {
              if (typeof v === 'number' || (!isNaN(v) && v !== null && v !== '')) {
                const numVal = Number(v);
                updatedTimings[k] = numVal;
                if (k === 'LLP_DI') updatedTimings['LPP_DI'] = numVal;
                if (k === 'LPP_DI') updatedTimings['LLP_DI'] = numVal;
              }
            }
          }
        }

        if (Object.keys(updatedTimings).length > 0) {
          console.log(`✅ [TIMING RESPONSE PARSED] Extracted ${Object.keys(updatedTimings).length} timing parameters for ${deviceKey}:`, updatedTimings);
          try {
            AsyncStorage.setItem(`device_timings_${deviceKey}`, JSON.stringify(updatedTimings));
          } catch (e) {
            console.error("Error saving updated timing response:", e);
          }

          setDevicesData(prev => ({
            ...prev,
            [deviceKey]: {
              ...prev[deviceKey],
              timingSettings: {
                ...(prev[deviceKey]?.timingSettings || DEFAULT_TIMINGS),
                ...updatedTimings,
                lastUpdated: new Date(),
              }
            }
          }));
        } else {
          console.log(`ℹ️ [TIMING RESPONSE] Message received on ${topic} but no timing parameters found:`, msgStr);
        }
      } catch (e) {
        console.error(`❌ Error parsing timing response for ${deviceKey}:`, e);
      }
      return;
    }

    if (topicType === 'cleantank') {
      console.log(`🚰 Processing cleantank message for ${deviceKey}`);
      try {
        const records = JSON.parse(msgStr);
        if (Array.isArray(records)) {
          const ct = records.find(r => r.n === 'CleanTank');
          if (ct && ct.vb !== undefined) {
            setDevicesData(prev => ({
              ...prev,
              [deviceKey]: {
                ...prev[deviceKey],
                cleanTankStatus: ct.vb,
              }
            }));
          }
        }
      } catch (e) {
        console.error("Failed to parse incoming cleantank message:", e);
      }
      return;
    }

    console.log(`📨 Unhandled topic: ${topic}`);
  }, [handleStatusResponse, handleDataMessage]);

  // ── Register MQTT connection callback ──
  useEffect(() => {
    const handleConnectionChange = (connected) => {
      console.log(`📡 MQTT Connection callback: ${connected ? 'CONNECTED' : 'DISCONNECTED'}`);

      if (connected) {
        console.log('✅ MQTT connected - attaching handlers and subscribing');
        handleMqttConnected();
      } else {
        console.log('❌ MQTT disconnected');
        setIsConnected(false);
        setConnectionStateSafe('disconnected');
      }
    };

    connectionCallbackUnsubscribe.current = onMqttConnectionChange(handleConnectionChange);

    return () => {
      if (connectionCallbackUnsubscribe.current) {
        connectionCallbackUnsubscribe.current();
        connectionCallbackUnsubscribe.current = null;
      }
    };
  }, []);

  // ── quickStatusCheck ──
  const quickStatusCheck = useCallback(async () => {
    console.log("📡 Quick status check for all available devices");

    if (!isNetworkAvailable && !isNetworkAvailableRef.current) {
      console.log("⏸️ No network - skipping quick status check");
      return { success: false, reason: 'No network' };
    }

    return await getAllDevicesStatusOnce(false, false);
  }, [isNetworkAvailable, getAllDevicesStatusOnce]);

  // ── Handle MQTT connected event ──
  const handleMqttConnected = useCallback(async () => {
    try {
      const client = await getMqttClient();

      if (!client || !client.connected) {
        console.log('⚠️ Client not connected after callback');
        return;
      }

      console.log('✅ MQTT client connected - setting up handlers');

      setMqttClient(client);
      setIsConnected(true);

      // Only remove message listener, DO NOT remove all listeners (preserves connect/reconnect/close)
      client.removeAllListeners("message");

      client.on("message", handleIncomingMessage);

      let connectTriggered = false;
      const handleConnect = async () => {
        if (connectTriggered) {
          console.log("⏳ Connect handler already triggered, skipping duplicate");
          return;
        }
        connectTriggered = true;

        console.log("✅ MQTT Connected (from client.on connect)");
        setIsConnected(true);

        const deviceKey = selectedExternalKeyRef.current;

        // Set connecting state
        if (deviceKey) {
          setConnectionState('connecting');
          setDeviceInitialLoadStatus(prev => ({
            ...prev,
            [deviceKey]: true
          }));
        }

        await new Promise(resolve => setTimeout(resolve, 1500));
        await subscribeToAllDevices(client);
        await new Promise(resolve => setTimeout(resolve, 1000));

        const devices = availableDevicesRef.current || [];
        console.log(`📡 MQTT connected: checking status for ${devices.length} devices in parallel`);
        await getAllDevicesStatusOnce(true, true);

        console.log('📡 Initial setup completed');
      };

      client.on("connect", handleConnect);

      client.on("close", () => {
        if (isMountedRef.current) {
          console.log("🔌 MQTT Disconnected (from client.on close)");
          setIsConnected(false);
          setConnectionStateSafe('disconnected');
          hasInitializedRef.current = false;
        }
      });

      client.on("reconnect", () => console.log("🔄 MQTT Reconnecting..."));
      client.on("error", (err) => console.log("❌ MQTT Error:", err));

      if (client.connected) {
        console.log("✅ Client already connected - triggering connect handler");
        handleConnect();
      }
    } catch (error) {
      console.error('❌ Error in handleMqttConnected:', error);
    }
  }, [handleIncomingMessage, getDeviceStatusOnce]);

  // ── AppState Listener ──
  useEffect(() => {
    const subscription = AppState.addEventListener(
      "change",
      async (nextAppState) => {
        const previousAppState = appStateRef.current;
        console.log(`📱 AppState: ${previousAppState} → ${nextAppState}`);
        appStateRef.current = nextAppState;
        setAppState(nextAppState);

        // ── APP GOES TO BACKGROUND ──
        if (nextAppState === "background" || nextAppState === "inactive") {
          console.log("⏸️ App entered background - starting 60s grace period");
          setIsAppInBackground(true);
          backgroundGraceActiveRef.current = true;

          if (appResumeTimeoutRef.current) {
            clearTimeout(appResumeTimeoutRef.current);
            appResumeTimeoutRef.current = null;
          }

          if (backgroundGraceTimerRef.current) {
            clearTimeout(backgroundGraceTimerRef.current);
          }

          appResumeProcessingRef.current = false;
          isResumingRef.current = false;

          // Start a 60-second grace timer before closing MQTT socket (prevents disconnect on quick app switch)
          backgroundGraceTimerRef.current = setTimeout(async () => {
            if (appStateRef.current === "background" || appStateRef.current === "inactive") {
              console.log("🧹 Background grace period expired (60s) - disconnecting MQTT to preserve resources");
              try {
                await disconnectMqtt(true);
              } catch (e) {
                console.log("⚠️ Error disconnecting MQTT on background grace:", e);
              }
              setIsConnected(false);
              setConnectionState('idle');
            }
            backgroundGraceActiveRef.current = false;
            backgroundGraceTimerRef.current = null;
          }, 60 * 1000);

          return;
        }

        // ── APP COMES TO FOREGROUND ──
        if (nextAppState === "active" && previousAppState !== "active") {
          console.log("▶️ App came to FOREGROUND");
          setIsAppInBackground(false);

          // Clear background grace disconnect timer
          if (backgroundGraceTimerRef.current) {
            clearTimeout(backgroundGraceTimerRef.current);
            backgroundGraceTimerRef.current = null;
          }
          backgroundGraceActiveRef.current = false;

          // Case A: MQTT is still connected (app returned within grace period)
          if (isMqttConnected()) {
            console.log("⚡ App resumed within grace period - MQTT connection is STILL ACTIVE!");
            setIsConnected(true);
            const deviceKey = selectedExternalKeyRef.current;
            if (deviceKey && deviceOnlineStatusRef.current[deviceKey] === true) {
              setConnectionState('online');
            }
            // Trigger a quiet, non-blocking background refresh without wiping UI
            getAllDevicesStatusOnce(false, false).catch(() => {});
            return;
          }

          // Case B: MQTT disconnected - reconnect
          isResumingRef.current = true;

          const now = Date.now();
          const timeSinceLastResume = now - lastAppResumeTime.current;
          lastAppResumeTime.current = now;

          if (timeSinceLastResume < 1000) {
            console.log("⏸️ Resume debounced - too soon");
            setTimeout(() => {
              isResumingRef.current = false;
            }, 500);
            return;
          }

          if (appResumeTimeoutRef.current) {
            clearTimeout(appResumeTimeoutRef.current);
            appResumeTimeoutRef.current = null;
          }

          if (appResumeProcessingRef.current) {
            console.log("⏳ Resume already processing, skipping");
            setTimeout(() => {
              isResumingRef.current = false;
            }, 500);
            return;
          }

          appResumeProcessingRef.current = true;

          appResumeTimeoutRef.current = setTimeout(async () => {
            try {
              console.log("🔄 Re-initializing on resume...");

              const deviceKey = selectedExternalKeyRef.current;
              if (!deviceKey) {
                console.log("⚠️ No device key on resume");
                appResumeProcessingRef.current = false;
                isResumingRef.current = false;
                return;
              }

              // Keep deviceInitialLoadComplete true so UI preserves current cards without flashing empty
              setConnectionState('connecting');

              // Ensure MQTT is connected
              let mqttConnected = isMqttConnected();
              if (!mqttConnected) {
                console.log("⏳ MQTT not connected, connecting...");
                try {
                  await getMqttClient();
                  let attempts = 0;
                  while (attempts < 10 && !isMqttConnected()) {
                    await new Promise(resolve => setTimeout(resolve, 500));
                    attempts++;
                  }
                  mqttConnected = isMqttConnected();
                } catch (e) {
                  console.error("❌ Failed to connect MQTT:", e);
                }
              }

              if (!mqttConnected) {
                console.log("❌ MQTT not connected after resume, retrying...");
                try {
                  await reconnectMqttClient();
                  await new Promise(resolve => setTimeout(resolve, 2000));
                } catch (e) {
                  console.error("❌ MQTT reconnect failed:", e);
                }
              }

              // Send GET_STATUS for fresh data on app resume
              const devices = availableDevicesRef.current || [];
              if (devices.length > 0) {
                console.log(`📤 App resume: checking status for ${devices.length} devices via GET_STATUS`);
                await getAllDevicesStatusOnce(true, false);
              } else if (deviceKey) {
                console.log(`📤 ${deviceKey}: GET_STATUS on app resume`);
                await getDeviceStatusOnce(deviceKey, true, false);
              }

            } catch (error) {
              console.error("❌ Error during app resume initialization:", error);
            } finally {
              appResumeProcessingRef.current = false;
              appResumeTimeoutRef.current = null;
              setTimeout(() => {
                isResumingRef.current = false;
              }, 300);
            }
          }, APP_RESUME_DELAY);
        }
      }
    );

    return () => {
      subscription.remove();
      if (appResumeTimeoutRef.current) {
        clearTimeout(appResumeTimeoutRef.current);
        appResumeTimeoutRef.current = null;
      }
      if (backgroundGraceTimerRef.current) {
        clearTimeout(backgroundGraceTimerRef.current);
        backgroundGraceTimerRef.current = null;
      }
    };
  }, []);

  // ── initDeviceData ──
  const initDeviceData = (deviceId) => {
    if (!devicesData[deviceId]) {
      setDevicesData(prev => ({
        ...prev,
        [deviceId]: {
          sensorData: { ...DEFAULT_SENSOR_DATA },
          actuatorStatus: { ...DEFAULT_ACTUATOR_STATUS },
          cropSettings: { ...DEFAULT_CROP_SETTINGS },
          deviceConfig: { ...DEFAULT_CONFIG },
          devices: [],
          deviceStatus: null,
          deviceStatusFlags: getDefaultDeviceStatus(),
          lastUpdated: null,
          lastDataReceived: null,
          hasReceivedData: false,
          isLiveData: false,
          isOnline: false,
        }
      }));
      setDeviceTimeout(deviceId, 180);

      setDeviceCheckingStatus(prev => ({
        ...prev,
        [deviceId]: false
      }));

      setDeviceInitialLoadStatus(prev => ({
        ...prev,
        [deviceId]: false
      }));

      setDeviceInitialLoadComplete(prev => ({
        ...prev,
        [deviceId]: false
      }));
    }
  };

  // ── loadSelectedDevice ──
  const loadSelectedDevice = async () => {
    try {
      const deviceId = await AsyncStorage.getItem(STORAGE_KEYS.SELECTED_DEVICE_ID);
      const deviceName = await AsyncStorage.getItem(STORAGE_KEYS.SELECTED_DEVICE_NAME);
      const extKey = await AsyncStorage.getItem(STORAGE_KEYS.SELECTED_EXTERNAL_KEY);

      console.log("📦 Loading selected device:", { deviceId, deviceName, extKey });

      if (deviceId) {
        setSelectedDeviceId(deviceId);
        let resolvedName = deviceName;
        if (!resolvedName) {
          const dev = availableDevices.find(d => d.id === deviceId);
          resolvedName = dev?.name || dev?.device_name || `Device ${deviceId.slice(-4)}`;
        }
        setSelectedDeviceName(resolvedName);
        if (resolvedName) {
          await AsyncStorage.setItem(STORAGE_KEYS.SELECTED_DEVICE_NAME, resolvedName);
        }

        if (extKey) {
          setSelectedExternalKey(extKey);
          console.log("✅ Using stored external key:", extKey);
          return { deviceId, deviceName: resolvedName, externalKey: extKey };
        }

        const device = availableDevices.find(d => d.id === deviceId);
        if (device && device.external_key) {
          setSelectedExternalKey(device.external_key);
          await AsyncStorage.setItem(STORAGE_KEYS.SELECTED_EXTERNAL_KEY, device.external_key);
          console.log("✅ Found external key from devices:", device.external_key);
          return { deviceId, deviceName: resolvedName, externalKey: device.external_key };
        }

        const storedKey = await AsyncStorage.getItem(STORAGE_KEYS.EXTERNAL_KEY);
        if (storedKey) {
          setSelectedExternalKey(storedKey);
          await AsyncStorage.setItem(STORAGE_KEYS.SELECTED_EXTERNAL_KEY, storedKey);
          console.log("✅ Using main external_key:", storedKey);
          return { deviceId, deviceName, externalKey: storedKey };
        }

        return { deviceId, deviceName, externalKey: null };
      }
      return null;
    } catch (error) {
      console.error("❌ Error loading selected device:", error);
      return null;
    }
  };

  // ── saveSelectedDevice ──
  const saveSelectedDevice = async (deviceId, deviceName, extKey) => {
    try {
      if (deviceId) {
        await AsyncStorage.setItem(STORAGE_KEYS.SELECTED_DEVICE_ID, deviceId);
        if (deviceName) {
          await AsyncStorage.setItem(STORAGE_KEYS.SELECTED_DEVICE_NAME, deviceName);
        }
        if (extKey) {
          await AsyncStorage.setItem(STORAGE_KEYS.SELECTED_EXTERNAL_KEY, extKey);
        }
        console.log("💾 Saved selected device:", deviceId, deviceName, "ext:", extKey);
      }
    } catch (error) {
      console.error("❌ Error saving selected device:", error);
    }
  };

  // ── selectDevice ──
  const selectDevice = async (deviceId, deviceName, userExplicitOffline = false) => {
    console.log(`🔌 Selecting device: ${deviceId} (${deviceName})`);

    let device = availableDevices.find(d => d.id === deviceId);
    if (!device) {
      console.log("🔄 Device not in availableDevices, refreshing...");
      const refreshedDevices = await loadAvailableDevices();
      device = refreshedDevices.find(d => d.id === deviceId);
      if (!device) {
        console.error("❌ Device not found after refresh:", deviceId);
        return false;
      }
    }

    const extKey = device.external_key;
    const resolvedName = deviceName || device.name || device.device_name || `Device ${deviceId.slice(-4)}`;
    console.log(`📌 Device external key: ${extKey}, name: ${resolvedName}`);

    setSelectedDeviceId(deviceId);
    setSelectedDeviceName(resolvedName);
    setSelectedExternalKey(extKey);
    await saveSelectedDevice(deviceId, resolvedName, extKey);

    const existingDevData = devicesData[extKey];
    if (existingDevData?.deviceStatusFlags) {
      setDeviceStatusFlags(existingDevData.deviceStatusFlags);
    } else {
      setDeviceStatusFlags(getDefaultDeviceStatus());
    }
    if (existingDevData?.deviceStatus !== undefined) {
      setDeviceStatus(existingDevData.deviceStatus);
    }

    try {
      await setActiveDevice(deviceId, extKey);
      setActiveDeviceId(deviceId);
      setExternalKey(extKey);
      await saveDevice(extKey, deviceId);
    } catch (error) {
      console.error("Error updating active device:", error);
    }

    // ── Select Device: Never send unsolicited GET_STATUS here ──
    // Status is determined strictly by app load/reload/resume and periodic data topic watchdog.
    const isOnline = deviceOnlineStatusRef.current[extKey] === true;
    setConnectionState(isOnline ? 'online' : 'offline');
    setDeviceInitialLoadStatus(prev => ({
      ...prev,
      [extKey]: false
    }));
    setDeviceInitialLoadComplete(prev => ({
      ...prev,
      [extKey]: true
    }));

    // ── Fix 1: Track if user explicitly selected an offline device ──
    // If the device is offline AND this was a deliberate user tap (userExplicitOffline=true),
    // suppress the auto-switch-to-online logic until this device itself comes online.
    if (!isOnline && userExplicitOffline) {
      userChoseOfflineRef.current = true;
      console.log(`⚠️ User explicitly selected OFFLINE device ${extKey} — auto-switch suppressed`);
    } else if (isOnline) {
      // Device is online: clear the flag so future auto-switch works normally.
      userChoseOfflineRef.current = false;
    }

    console.log(`✅ Device selected with external key: ${extKey} (status: ${isOnline ? 'ONLINE' : 'OFFLINE'})`);
    return true;
  };

  // ── Getters ──
  const getSelectedDeviceId = () => selectedDeviceId;
  const getSelectedDeviceName = () => selectedDeviceName;
  const getSelectedExternalKey = () => selectedExternalKey;

  const getSelectedDeviceData = () => {
    const key = selectedExternalKey || externalKey;
    if (!key) return null;
    return devicesData[key] || null;
  };

  const getSelectedDeviceSensorData = () => {
    const key = selectedExternalKey || externalKey;
    if (!key) return DEFAULT_SENSOR_DATA;
    const data = devicesData[key];
    return data?.sensorData || DEFAULT_SENSOR_DATA;
  };

  const getSelectedDeviceActuatorStatus = () => {
    const key = selectedExternalKey || externalKey;
    if (!key) return DEFAULT_ACTUATOR_STATUS;
    const data = devicesData[key];
    return data?.actuatorStatus || DEFAULT_ACTUATOR_STATUS;
  };

  const getSelectedDeviceCropSettings = () => {
    const key = selectedExternalKey || externalKey;
    if (!key) return DEFAULT_CROP_SETTINGS;
    const data = devicesData[key];
    return data?.cropSettings || DEFAULT_CROP_SETTINGS;
  };

  const getSelectedDeviceConfig = () => {
    const key = selectedExternalKey || externalKey;
    if (!key) return DEFAULT_CONFIG;
    const data = devicesData[key];
    return data?.deviceConfig || DEFAULT_CONFIG;
  };

  const getSelectedDeviceStatusFlags = () => {
    const key = selectedExternalKey || externalKey;
    if (!key) return getDefaultDeviceStatus();
    const data = devicesData[key];
    return data?.deviceStatusFlags || getDefaultDeviceStatus();
  };

  const getSelectedDeviceTimings = () => {
    const key = selectedExternalKey || externalKey;
    if (!key) return DEFAULT_TIMINGS;
    const data = devicesData[key];
    return data?.timingSettings || DEFAULT_TIMINGS;
  };

  const getSelectedDeviceCleanTankStatus = () => {
    const key = selectedExternalKey || externalKey;
    if (!key) return false;
    const data = devicesData[key];
    return data?.cleanTankStatus || false;
  };

  // ── getDeviceStatusSync ──
  // Reads from STATE (not refs) so the function's identity changes whenever
  // a device's online/load status changes — consumers that memoize on it
  // (e.g. the header status in (main)/_layout) recompute with fresh values
  // instead of freezing on the status from the very first render.
  const getDeviceStatusSync = useCallback((deviceKey) => {
    if (!deviceKey) {
      return { isOnline: false, hasData: false, data: null, isLoading: false, isChecking: false, hasPendingRequest: false, isInitialLoadComplete: false };
    }

    const isOnline = deviceOnlineStatus[deviceKey] || false;
    const hasData = devicesData[deviceKey]?.hasReceivedData || false;
    const data = devicesData[deviceKey] || null;
    const isLoading = deviceInitialLoadStatus[deviceKey] || false;
    const isChecking = !!statusCheckLockRef.current[deviceKey];
    const hasPendingRequest = !!pendingRequestsRef.current[deviceKey];
    const isInitialLoadComplete = deviceInitialLoadComplete[deviceKey] || false;

    return { isOnline, hasData, data, isLoading, isChecking, hasPendingRequest, isInitialLoadComplete };
  }, [deviceOnlineStatus, deviceInitialLoadStatus, deviceInitialLoadComplete, devicesData]);

  // ── getSelectedDeviceOnlineStatus (FIXED) ──
  const getSelectedDeviceOnlineStatus = useCallback(() => {
    const key = selectedExternalKeyRef.current || externalKey;
    if (!key) {
      return 'loading';
    }

    const isLoadComplete = deviceInitialLoadCompleteRef.current[key] === true;
    const isLoading = deviceInitialLoadStatusRef.current[key] === true;
    const isOnline = deviceOnlineStatusRef.current[key];

    // If still loading, show loading
    if (isLoading || !isLoadComplete) {
      return 'loading';
    }

    // Only return true/false if load is complete
    if (isLoadComplete) {
      return isOnline === true;
    }

    return 'loading';
  }, [externalKey]);

  // ── isDeviceChecking ──
  const isDeviceChecking = useCallback((deviceKey) => {
    if (!deviceKey) return false;

    if (statusCheckLockRef.current[deviceKey]) {
      return true;
    }

    if (pendingRequestsRef.current[deviceKey]) {
      return true;
    }

    return deviceCheckingStatusRef.current[deviceKey] === true;
  }, []);

  // ── isDeviceInInitialLoad ──
  const isDeviceInInitialLoad = useCallback((deviceKey) => {
    if (!deviceKey) return false;

    if (deviceInitialLoadCompleteRef.current[deviceKey] === true) {
      return false;
    }

    if (pendingRequestsRef.current[deviceKey]) {
      return true;
    }

    return deviceInitialLoadStatusRef.current[deviceKey] === true;
  }, []);

  // ── requestStatusForAllDevices ──
  const requestStatusForAllDevices = useCallback(async () => {
    console.log("📡 Requesting status for all devices");
    return await getAllDevicesStatusOnce(true, false);
  }, [getAllDevicesStatusOnce]);

  // ── checkSingleDeviceStatus ──
  const checkSingleDeviceStatus = useCallback(async (externalKey) => {
    if (!externalKey) {
      console.log("⚠️ No external key provided");
      return { success: false, reason: 'No external key' };
    }

    console.log(`🔍 Checking status for ${externalKey}`);

    if (!isNetworkAvailable && !isNetworkAvailableRef.current) {
      console.log("⏸️ No network - skipping single device check");
      return { success: false, reason: 'No network' };
    }

    try {
      return await getDeviceStatusOnce(externalKey, true, false);
    } catch (error) {
      console.error(`❌ Error checking ${externalKey}:`, error);
      return { success: false, error };
    }
  }, [isNetworkAvailable, getDeviceStatusOnce]);

  // ── subscribeToAllDevices ──
  const subscribeToAllDevices = async (client) => {
    if (!client) {
      console.log("⚠️ No client provided");
      return;
    }

    if (!client.connected) {
      console.log("⏳ Client not connected, waiting...");
      let attempts = 0;
      while (attempts < 20 && !client.connected) {
        await new Promise(resolve => setTimeout(resolve, 500));
        attempts++;
      }
      if (!client.connected) {
        console.log("❌ Client still not connected");
        return;
      }
    }

    const devices = availableDevices.length > 0 ? availableDevices : await loadAvailableDevices();
    console.log(`📡 Subscribing to ${devices.length} devices...`);

    for (const device of devices) {
      const externalKey = device.external_key;
      await subscribeToTopic(client, `/messages/${externalKey}/data`);
      await subscribeToTopic(client, `/messages/${externalKey}/status`);
      await subscribeToTopic(client, `/messages/${externalKey}/timings`);
      await subscribeToTopic(client, `/messages/${externalKey}/cleantank`);
      await subscribeToTopic(client, `${externalKey}/timing_resp`);
      await subscribeToTopic(client, `/messages/${externalKey}/timing_resp`);
      await subscribeToTopic(client, `${externalKey}/timings_resp`);
      await subscribeToTopic(client, `/messages/${externalKey}/timings_resp`);
      console.log(`✅ Subscribed to topics for: ${externalKey}`);
    }
  };

  // ── subscribeToTopic ──
  const subscribeToTopic = (client, topic) => {
    return new Promise((resolve) => {
      if (!client || !client.connected) {
        resolve(false);
        return;
      }

      client.subscribe(topic, { qos: 1 }, (err) => {
        if (err) {
          console.log(`❌ Subscribe error for ${topic}:`, err);
          resolve(false);
        } else {
          console.log(`📡 Subscribed to ${topic}`);
          resolve(true);
        }
      });
    });
  };

  // ── Network Listener: handles Internet ON / OFF transitions ──
  const prevNetworkStateRef = useRef(null);
  const isNetworkRestoringRef = useRef(false);

  // ── Internet Lost Handler ──
  const handleInternetLost = useCallback(() => {
    console.log('⚠️ [Network] Internet disconnected (OFF) - setting app and devices OFFLINE');
    setIsNetworkAvailable(false);
    isNetworkAvailableRef.current = false;
    setConnectionState('offline');
    setIsConnected(false);

    const devices = availableDevicesRef.current || [];
    const selectedKey = selectedExternalKeyRef.current;

    // Immediately mark all devices OFFLINE in state and ref
    setDeviceOnlineStatus(prev => {
      const updated = { ...prev };
      devices.forEach(d => {
        if (d.external_key) {
          updated[d.external_key] = false;
          deviceOnlineStatusRef.current[d.external_key] = false;
        }
      });
      if (selectedKey) {
        updated[selectedKey] = false;
        deviceOnlineStatusRef.current[selectedKey] = false;
      }
      return updated;
    });

    setDeviceConnectionStatus(prev => {
      const updated = { ...prev };
      devices.forEach(d => {
        if (d.external_key) updated[d.external_key] = 'offline';
      });
      if (selectedKey) updated[selectedKey] = 'offline';
      return updated;
    });

    // Clear all watchdog / status response timers for all devices
    devices.forEach(d => {
      if (d.external_key) clearAllTimersForDevice(d.external_key);
    });
    if (selectedKey) {
      clearAllTimersForDevice(selectedKey);
    }

    // Disconnect MQTT client cleanly since internet is gone
    disconnectMqtt(true).catch(e => console.log('⚠️ Error disconnecting MQTT on network loss:', e));
  }, [clearAllTimersForDevice]);

  // ── Internet Restored Handler ──
  // User Requirement: When internet is restored (OFF -> ON), do NOT mark online immediately!
  // Reconnect MQTT -> Publish GET_STATUS to /messages/{deviceKey}/get_stat.
  // Device is marked ONLINE ONLY when hardware sends response or telemetry /data!
  const handleInternetRestored = useCallback(async () => {
    if (isNetworkRestoringRef.current) {
      console.log('⏳ [Network] Internet restore already in progress, skipping duplicate');
      return;
    }
    isNetworkRestoringRef.current = true;

    console.log('📶 [Network] Internet restored (ON) - reconnecting MQTT and querying status via GET_STATUS...');
    setIsNetworkAvailable(true);
    isNetworkAvailableRef.current = true;

    // Transition connection state to 'connecting' (do NOT mark online yet!)
    setConnectionState('connecting');

    const devices = availableDevicesRef.current || [];
    const selectedKey = selectedExternalKeyRef.current;

    // Devices stay OFFLINE in deviceOnlineStatus until GET_STATUS response or live /data arrives!
    setDeviceConnectionStatus(prev => {
      const updated = { ...prev };
      devices.forEach(d => {
        if (d.external_key) updated[d.external_key] = 'connecting';
      });
      if (selectedKey) updated[selectedKey] = 'connecting';
      return updated;
    });

    try {
      // Connect / Reconnect MQTT
      let client = await getMqttClient();
      let attempts = 0;
      while (attempts < 15 && !isMqttConnected()) {
        await new Promise(resolve => setTimeout(resolve, 400));
        attempts++;
      }

      if (isMqttConnected() && client) {
        setIsConnected(true);
        console.log('✅ [Network] MQTT connected after internet restored - subscribing to topics...');
        await subscribeToAllDevices(client);

        // Publish GET_STATUS to all devices with forceRefresh = true
        // Note: markDeviceOnline will only be called when hardware replies to GET_STATUS or publishes /data
        console.log('📤 [Network] Publishing GET_STATUS to all devices after internet restore...');
        if (devices.length > 0) {
          await getAllDevicesStatusOnce(true, false);
        } else if (selectedKey) {
          await getDeviceStatusOnce(selectedKey, true, false);
        }
      } else {
        console.warn('⚠️ [Network] Could not connect MQTT immediately after internet restored, attempting reconnect...');
        await reconnectMqttClient();
      }
    } catch (err) {
      console.error('❌ [Network] Error restoring connection after internet returned:', err);
    } finally {
      isNetworkRestoringRef.current = false;
    }
  }, [clearAllTimersForDevice, getAllDevicesStatusOnce, getDeviceStatusOnce]);

  // ── Network State Listener Effect ──
  useEffect(() => {
    const checkInitialNetwork = async () => {
      try {
        const state = await NetInfo.fetch();
        const connected = Boolean(state.isConnected && state.isInternetReachable !== false);
        setIsNetworkAvailable(connected);
        isNetworkAvailableRef.current = connected;
        prevNetworkStateRef.current = connected;
        console.log(`📶 Initial network state: ${connected ? 'ONLINE' : 'OFFLINE'}`);

        if (!connected) {
          handleInternetLost();
        }
      } catch (error) {
        console.error('❌ Network check error:', error);
        setIsNetworkAvailable(false);
        isNetworkAvailableRef.current = false;
        prevNetworkStateRef.current = false;
        handleInternetLost();
      }
    };

    checkInitialNetwork();

    const unsubscribe = NetInfo.addEventListener(state => {
      const connected = Boolean(state.isConnected && state.isInternetReachable !== false);
      const prevConnected = prevNetworkStateRef.current;

      if (prevConnected !== null && prevConnected === connected) {
        return; // No change in network reachability
      }

      console.log(`📶 Network state changed: ${prevConnected} → ${connected}`);
      prevNetworkStateRef.current = connected;
      setIsNetworkAvailable(connected);
      isNetworkAvailableRef.current = connected;

      if (!connected) {
        handleInternetLost();
      } else {
        handleInternetRestored();
      }
    });

    networkUnsubscribeRef.current = unsubscribe;

    return () => {
      if (networkUnsubscribeRef.current) {
        networkUnsubscribeRef.current();
        networkUnsubscribeRef.current = null;
      }
    };
  }, [handleInternetLost, handleInternetRestored]);

  // ── publish ──
  const publish = (topic, message) => {
    return publishWithRetry(topic, message, 2);
  };

  // ── loadAvailableDevices ──
  const loadAvailableDevices = async () => {
    try {
      const things = await getAllThings();
      if (things && things.length > 0) {
        setAvailableDevices(things);

        for (const thing of things) {
          initDeviceData(thing.external_key);
          setDeviceConnectionStatus(prev => ({
            ...prev,
            [thing.external_key]: 'connecting'
          }));
          setDeviceTimeout(thing.external_key, 180);
        }

        const savedDeviceId = await AsyncStorage.getItem(STORAGE_KEYS.ACTIVE_DEVICE_ID);
        const savedKey = await AsyncStorage.getItem(STORAGE_KEYS.EXTERNAL_KEY);

        let active = null;
        if (savedDeviceId && savedKey) {
          const exists = things.find(t => t.id === savedDeviceId);
          if (exists) {
            active = { publisherId: savedDeviceId, externalKey: savedKey };
            setActiveDeviceId(savedDeviceId);
            setExternalKey(savedKey);
          }
        }

        if (!active) {
          active = await getActiveDevice();
        }

        if (active && active.publisherId) {
          const exists = things.find(t => t.id === active.publisherId);
          if (exists) {
            setActiveDeviceId(active.publisherId);
            setExternalKey(active.externalKey);
            await saveDevice(active.externalKey, active.publisherId);
          } else {
            const firstThing = things[0];
            await setActiveDevice(firstThing.id, firstThing.external_key);
            setActiveDeviceId(firstThing.id);
            setExternalKey(firstThing.external_key);
            await saveDevice(firstThing.external_key, firstThing.id);
          }
        } else if (things.length > 0) {
          const firstThing = things[0];
          await setActiveDevice(firstThing.id, firstThing.external_key);
          setActiveDeviceId(firstThing.id);
          setExternalKey(firstThing.external_key);
          await saveDevice(firstThing.external_key, firstThing.id);
        }

        return things;
      }
      return [];
    } catch (error) {
      console.error("Error loading available devices:", error);
      return [];
    }
  };

  // ── saveDevice ──
  const saveDevice = async (key, deviceId) => {
    try {
      if (key) {
        await AsyncStorage.setItem(STORAGE_KEYS.EXTERNAL_KEY, key);
        console.log("💾 Saved external_key:", key);
      }
      if (deviceId) {
        await AsyncStorage.setItem(STORAGE_KEYS.ACTIVE_DEVICE_ID, deviceId);
        console.log("💾 Saved activeDeviceId:", deviceId);
      }
    } catch (error) {
      console.error("❌ Error saving device:", error);
    }
  };

  // ── initializeMqtt ──
  const initializeMqtt = async () => {
    if (!isAuthenticated || !token) {
      console.log("⏳ Not authenticated, skipping MQTT init");
      setIsReady(true);
      setConnectionState('idle');
      return;
    }

    if (isSignupFlow) {
      console.log("⏳ In signup flow - skipping MQTT initialization");
      setIsReady(true);
      return;
    }

    if (isInitializing) {
      console.log("⏳ Already initializing, skipping...");
      return;
    }

    console.log("🔧 initializeMqtt called");

    const devices = await loadAvailableDevices();

    const selected = await loadSelectedDevice();
    console.log("📦 Selected device loaded:", selected);

    if (!selected && devices.length > 0) {
      const lastDevice = devices[devices.length - 1];
      const autoName = lastDevice.name || lastDevice.device_name || `Device ${(lastDevice.id || '').slice(-4)}`;
      console.log(`🔌 No selected device, auto-selecting: ${autoName} (${lastDevice.id})`);
      await selectDevice(lastDevice.id, autoName);
    }

    if (selected && !selectedExternalKey) {
      const device = devices.find(d => d.id === selected.deviceId);
      if (device && device.external_key) {
        setSelectedExternalKey(device.external_key);
        await AsyncStorage.setItem(STORAGE_KEYS.SELECTED_EXTERNAL_KEY, device.external_key);
        console.log("✅ Set missing external key:", device.external_key);
      }
    }

    console.log(`✅ Current selectedExternalKey: ${selectedExternalKey}`);

    const storedKey = await AsyncStorage.getItem(STORAGE_KEYS.EXTERNAL_KEY);

    if (!storedKey) {
      console.log("⚠️ No external_key found - Skipping MQTT connection");
      setExternalKey(null);
      setIsReady(true);
      setConnectionState('idle');
      return;
    }

    if (!selectedExternalKey && storedKey) {
      setSelectedExternalKey(storedKey);
      await AsyncStorage.setItem(STORAGE_KEYS.SELECTED_EXTERNAL_KEY, storedKey);
      console.log("✅ Set selectedExternalKey from external_key:", storedKey);
    }

    console.log("✅ external_key found, proceeding with MQTT connection");

    setIsInitializing(true);

    try {
      // Restore cached sensor data ONLY - do NOT mark online/offline from cache
      await restoreAllDevicesData();
      setExternalKey(storedKey);

      // Set connecting state - we'll determine online/offline from GET_STATUS response
      setConnectionState('connecting');
      if (devices && devices.length > 0) {
        setDeviceInitialLoadStatus(prev => {
          const updated = { ...prev };
          devices.forEach(d => {
            if (d.external_key) updated[d.external_key] = true;
          });
          return updated;
        });
        setDeviceInitialLoadComplete(prev => {
          const updated = { ...prev };
          devices.forEach(d => {
            if (d.external_key) updated[d.external_key] = false;
          });
          return updated;
        });
      } else if (storedKey) {
        setDeviceInitialLoadStatus(prev => ({
          ...prev,
          [storedKey]: true
        }));
        setDeviceInitialLoadComplete(prev => ({
          ...prev,
          [storedKey]: false
        }));
      }

      await updateMqttPassword(storedKey);
      await cleanupMqtt();

      await getMqttClient();

      setIsReady(true);
      hasInitializedRef.current = true;
    } catch (error) {
      console.error("❌ Error in MQTT initialization:", error);
      setIsReady(true);
      setConnectionState('connecting');
    } finally {
      setIsInitializing(false);
    }
  };

  // ── restoreAllDevicesData (ONLY for sensor data, NOT for status) ──
  const restoreAllDevicesData = async () => {
    try {
      const cached = await loadLastData();
      if (!cached) {
        console.log("🗂️ No cached MQTT snapshot found");
        return false;
      }

      if (cached.devicesData) {
        const restored = {};

        for (const [key, dev] of Object.entries(cached.devicesData)) {
          restored[key] = {
            sensorData: dev.sensorData ? {
              ...dev.sensorData,
              lastUpdated: dev.sensorData.lastUpdated ? new Date(dev.sensorData.lastUpdated) : null,
              deviceStatus: null,
              deviceStatusFlags: null,
            } : { ...DEFAULT_SENSOR_DATA },
            actuatorStatus: dev.actuatorStatus ? {
              ...dev.actuatorStatus,
              lastUpdated: dev.actuatorStatus.lastUpdated ? new Date(dev.actuatorStatus.lastUpdated) : null,
            } : { ...DEFAULT_ACTUATOR_STATUS },
            cropSettings: dev.cropSettings ? {
              ...dev.cropSettings,
              lastUpdated: dev.cropSettings.lastUpdated ? new Date(dev.cropSettings.lastUpdated) : null,
            } : { ...DEFAULT_CROP_SETTINGS },
            deviceConfig: { ...DEFAULT_CONFIG },
            devices: dev.devices || [],
            deviceStatus: null,
            deviceStatusFlags: getDefaultDeviceStatus(),
            lastUpdated: dev.lastUpdated ? new Date(dev.lastUpdated) : null,
            lastDataReceived: dev.lastDataReceived || null,
            hasReceivedData: dev.hasReceivedData || false,
            isLiveData: false,
            isOnline: false, // NEVER set online from cache
          };
        }

        setDevicesData(restored);
        console.log("🗂️ Restored sensor data for", Object.keys(restored).length, "devices");
        console.log("📌 NOTE: Online/Offline status will be determined by GET_STATUS response");
      }

      console.log("🗂️ Restored last MQTT snapshot from AsyncStorage (sensor data only)");
      return true;
    } catch (error) {
      console.error("❌ Error restoring last MQTT snapshot:", error);
      return false;
    }
  };

  // ── persistTimer ──
  // ✅ FIX 3: Debounce increased from 600 ms → 5 000 ms.
  // Before, every incoming MQTT message (every ~30 s per device, but with 2
  // devices and both data + status topics that's several writes/minute) was
  // triggering an AsyncStorage write after only 600 ms of silence.  The write
  // itself is cheap but it was spamming the "🗂️ saved" log and causing
  // unnecessary I/O churn.  5 s is still short enough that we never lose more
  // than one reporting interval of data on a hard kill.
  const persistTimer = useRef(null);
  useEffect(() => {
    const hasRealData = Object.keys(devicesData).length > 0;
    if (!hasRealData) return;

    if (persistTimer.current) clearTimeout(persistTimer.current);
    persistTimer.current = setTimeout(() => {
      const cacheData = {
        devicesData,
        savedAt: Date.now(),
      };
      saveLastData(cacheData);
    }, 5000); // was 600 ms — now 5 s to avoid per-message writes

    return () => {
      if (persistTimer.current) clearTimeout(persistTimer.current);
    };
  }, [devicesData]);

  // ── cleanupMqtt ──
  const cleanupMqtt = async () => {
    if (backgroundGraceTimerRef.current) {
      clearTimeout(backgroundGraceTimerRef.current);
      backgroundGraceTimerRef.current = null;
    }
    if (timeoutCheckInterval.current) {
      clearInterval(timeoutCheckInterval.current);
      timeoutCheckInterval.current = null;
    }
    if (connectionCheckInterval.current) {
      clearInterval(connectionCheckInterval.current);
      connectionCheckInterval.current = null;
    }
    if (mqttClient) {
      try {
        const devices = availableDevices.length > 0 ? availableDevices : await loadAvailableDevices();
        for (const device of devices) {
          const topics = [
            `/messages/${device.external_key}/data`,
            `/messages/${device.external_key}/status`,
            `/messages/${device.external_key}/timings`,
            `/messages/${device.external_key}/cleantank`,
            `${device.external_key}/timing_resp`,
            `/messages/${device.external_key}/timing_resp`,
            `${device.external_key}/timings_resp`,
            `/messages/${device.external_key}/timings_resp`,
          ];
          for (const topic of topics) {
            mqttClient.unsubscribe(topic, (err) => {
              if (err) console.log(`⚠️ Error unsubscribing from ${topic}:`, err);
            });
          }
        }
        mqttClient.removeAllListeners();
        await disconnectMqtt(true);
        console.log("🧹 MQTT cleaned up");
      } catch (error) {
        console.error("Error cleaning up MQTT:", error);
      }
    }
    setIsConnected(false);
    setMqttClient(null);
    setDeviceStatus(null);
    setConnectionStateSafe('idle');

    isUsingGetStat.current = true;
    getStatStartTime.current = null;
    hasInitializedRef.current = false;
  };

  // ── connectToDevice ──
  const connectToDevice = async (deviceId, externalKey) => {
    console.log(`🔌 Connecting to device: ${deviceId} (${externalKey})`);
    setActiveDeviceId(deviceId);
    setExternalKey(externalKey);
    await saveDevice(externalKey, deviceId);
    await forceReconnect(externalKey);
    return true;
  };

  // ── forceReconnect ──
  const forceReconnect = async (newKey) => {
    console.log("🔄 Force reconnecting MQTT...");

    try {
      if (newKey) {
        console.log("   New external key:", newKey);
        await AsyncStorage.setItem(STORAGE_KEYS.EXTERNAL_KEY, newKey);
        setExternalKey(newKey);
        await updateMqttPassword(newKey);
      }

      hasInitializedRef.current = false;
      await cleanupMqtt();
      setIsConnected(false);

      if (newKey) {
        await reconnectMqttClient(newKey);
      } else {
        await reconnectMqttClient();
      }

      await initializeMqtt();
      console.log(`✅ Force reconnect completed. isConnected: ${isConnected}`);
    } catch (error) {
      console.error("❌ Force reconnect error:", error);
      throw error;
    }
  };

  // ── switchToDevice ──
  const switchToDevice = async (thingId, externalKey) => {
    console.log(`🔄 Switching to device: ${thingId} (${externalKey})`);
    setIsSwitchingDevice(true);

    try {
      await AsyncStorage.setItem(STORAGE_KEYS.PUBLISHER_ID, String(thingId));
      await AsyncStorage.setItem(STORAGE_KEYS.EXTERNAL_KEY, externalKey);
      await AsyncStorage.setItem(STORAGE_KEYS.ACTIVE_DEVICE_ID, thingId);

      setActiveDeviceId(thingId);
      setExternalKey(externalKey);
      await forceReconnect(externalKey);

      console.log("✅ Successfully switched to device:", thingId);
      setIsSwitchingDevice(false);
      return true;
    } catch (error) {
      console.error("❌ Error switching device:", error);
      setIsSwitchingDevice(false);
      return false;
    }
  };

  // ── getDeviceData ──
  const getDeviceData = (deviceKey) => {
    return devicesData[deviceKey] || null;
  };

  // ── getDeviceStatus ──
  const getDeviceStatus = (deviceKey) => {
    if (deviceOnlineStatus[deviceKey] === undefined || deviceOnlineStatus[deviceKey] === null) {
      return 'loading';
    }
    return deviceOnlineStatus[deviceKey] || false;
  };

  // ── forceRefreshData ──
  const forceRefreshData = async () => {
    console.log('🔄 Force refreshing all device data...');

    if (!isNetworkAvailable && !isNetworkAvailableRef.current) {
      console.log('⏸️ No network - cannot refresh');
      return false;
    }

    try {
      let client = await getMqttClient();
      if (!client || !client.connected) {
        console.log('🔄 MQTT disconnected - reconnecting for refresh');
        await reconnectMqttClient();
        client = await getMqttClient();
      }

      if (client && client.connected) {
        setIsConnected(true);
        await subscribeToAllDevices(client);

        const result = await getAllDevicesStatusOnce(true, false);

        console.log('✅ Force refresh completed');
        return result.success;
      } else {
        console.log('❌ Could not connect MQTT for refresh');
        return false;
      }
    } catch (error) {
      console.error('❌ Force refresh error:', error);
      return false;
    }
  };

  // ── publishActuatorStatus ──
  const publishActuatorStatus = async (deviceKey, status) => {
    if (!deviceKey) {
      console.log("⚠️ No device key provided");
      return false;
    }

    const devData = devicesData[deviceKey] || {};
    const previousStatus = devData.actuatorStatus || {};
    const isBuzzerActive = Boolean(
      devData.deviceStatusFlags?.buzzer ??
      devData.sensorData?.buzzer ??
      previousStatus.buzzer ??
      false
    );
    const payload = buildActuatorPayload(status, deviceKey, previousStatus, isBuzzerActive);
    console.log(`📤 Publishing actuator to /messages/${deviceKey}/actuator:`, JSON.stringify(payload));
    const success = await publish(`/messages/${deviceKey}/actuator`, JSON.stringify(payload));

    if (success) {
      console.log(`✅ Actuator published successfully`);
    } else {
      console.log(`❌ Actuator publish FAILED`);
    }
    return success;
  };

  // ── acknowledgeBuzzer (BUZ_ACK = true) ──
  const acknowledgeBuzzer = useCallback(async (deviceKey) => {
    const key = deviceKey || selectedExternalKeyRef.current || externalKeyRef.current;
    if (!key) {
      console.log("⚠️ No device key provided for acknowledgeBuzzer");
      return false;
    }
    const currentStatus = devicesData[key]?.actuatorStatus || {};
    console.log(`🔕 Acknowledging buzzer for ${key} (BUZ_ACK = true)`);
    // Explicitly pass isBuzzerActive = true since acknowledgeBuzzer is called to silence the sounding alarm
    const payload = buildActuatorPayload({ ...currentStatus, BUZ_ACK: true, buzzer: false }, key, currentStatus, true);
    console.log(`📤 Publishing buzzer ack to /messages/${key}/actuator:`, JSON.stringify(payload));
    const success = await publish(`/messages/${key}/actuator`, JSON.stringify(payload));
    if (success) {
      setDevicesData(prev => {
        const cur = prev[key];
        if (!cur) return prev;
        return {
          ...prev,
          [key]: {
            ...cur,
            actuatorStatus: {
              ...(cur.actuatorStatus || {}),
              buzzer: false,
              BUZ_ACK: false,
            },
            deviceStatusFlags: {
              ...(cur.deviceStatusFlags || {}),
              buzzer: false,
              buzzerStatus: false,
            },
            sensorData: {
              ...(cur.sensorData || {}),
              buzzer: false,
            },
          },
        };
      });
    }
    return success;
  }, [publish, devicesData]);

  // ── publishSettings ──
  const publishSettings = async (deviceKey, settings) => {
    if (!deviceKey) {
      console.log("⚠️ No device key provided");
      return false;
    }

    const payload = buildSettingsPayload(settings, deviceKey);
    const success = await publish(`/messages/${deviceKey}/settings`, JSON.stringify(payload));

    if (success) {
      console.log(`✅ Settings published to ${deviceKey}`);
      setDevicesData(prev => ({
        ...prev,
        [deviceKey]: {
          ...prev[deviceKey],
          cropSettings: { ...settings, lastUpdated: new Date() },
        }
      }));

      if (deviceKey === selectedExternalKeyRef.current) {
        setCropSettings({ ...settings, lastUpdated: new Date() });
      }
    }
    return success;
  };

  // ── publishTimings ──
  const publishTimings = async (deviceKey, timings) => {
    if (!deviceKey) {
      console.log("⚠️ No device key provided for timings");
      return false;
    }

    // Subscribe to timing response topics when publishing timings
    try {
      const client = await getMqttClient();
      if (client && client.connected) {
        const respTopics = [
          `${deviceKey}/timing_resp`,
          `/messages/${deviceKey}/timing_resp`,
          `${deviceKey}/timings_resp`,
          `/messages/${deviceKey}/timings_resp`,
          `/messages/${deviceKey}/timings`,
        ];
        for (const t of respTopics) {
          subscribeToTopic(client, t);
        }
        console.log(`📡 [publishTimings] Subscribed to timing response topics for: ${deviceKey}`);
      }
    } catch (subErr) {
      console.warn("⚠️ Failed to ensure timing_resp subscription before publish:", subErr);
    }

    const previousTimings = devicesData[deviceKey]?.timingSettings || DEFAULT_TIMINGS;
    const mergedTimings = { ...previousTimings, ...timings };
    const payload = buildTimingsPayload(mergedTimings);
    console.log(`📤 Publishing timings to /messages/${deviceKey}/timings:`, JSON.stringify(payload));
    const success = await publish(`/messages/${deviceKey}/timings`, JSON.stringify(payload));

    if (success) {
      console.log(`✅ Timings published to ${deviceKey}`);
      try {
        await AsyncStorage.setItem(`device_timings_${deviceKey}`, JSON.stringify(mergedTimings));
      } catch (err) {
        console.error("Error storing timings:", err);
      }
      setDevicesData(prev => ({
        ...prev,
        [deviceKey]: {
          ...prev[deviceKey],
          timingSettings: { ...mergedTimings, lastUpdated: new Date() },
        }
      }));
    } else {
      console.log(`❌ Timings publish FAILED to ${deviceKey}`);
    }
    return success;
  };

  // ── publishCleanTank ──
  const publishCleanTank = async (deviceKey, isCleaning) => {
    if (!deviceKey) {
      console.log("⚠️ No device key provided for cleantank");
      return false;
    }

    const payload = buildCleanTankPayload(isCleaning);
    console.log(`📤 Publishing clean tank (${isCleaning ? 'START' : 'STOP'}) to /messages/${deviceKey}/cleantank`);
    const success = await publish(`/messages/${deviceKey}/cleantank`, JSON.stringify(payload));

    if (success) {
      console.log(`✅ CleanTank published to ${deviceKey}`);
      setDevicesData(prev => ({
        ...prev,
        [deviceKey]: {
          ...prev[deviceKey],
          cleanTankStatus: Boolean(isCleaning),
        }
      }));
    } else {
      console.log(`❌ CleanTank publish FAILED to ${deviceKey}`);
    }
    return success;
  };

  // ── publishConfig ──
  const publishConfig = async (deviceKey, config) => {
    if (!deviceKey) {
      console.log("⚠️ No device key provided");
      return false;
    }

    const previousConfig = devicesData[deviceKey]?.deviceConfig || {};
    // Ensure boot_ack is ALWAYS false when publishing regular configuration
    const mergedConfig = { ...previousConfig, ...config, boot_ack: false };
    const payload = buildConfigPayload(deviceKey, mergedConfig, previousConfig);
    const success = await publish(`/messages/${deviceKey}/cfg`, JSON.stringify(payload));

    if (success) {
      console.log(`✅ Config published to ${deviceKey}`);

      const publishedReportInterval = mergedConfig.report_interval || 180;

      setDeviceTimeout(deviceKey, publishedReportInterval);
      setReportInterval(publishedReportInterval);

      try {
        await AsyncStorage.setItem(STORAGE_KEYS.REPORT_INTERVAL, String(publishedReportInterval));
      } catch (error) {
        console.error('❌ Error saving report_interval:', error);
      }

      // Keep previous auto_mode: auto_mode is only updated when confirmed by device telemetry (/data or /status)
      const updatedDeviceConfig = {
        ...mergedConfig,
        auto_mode: previousConfig.auto_mode ?? false,
        bypaslvl: mergedConfig.bypaslvl ?? previousConfig.bypaslvl ?? false,
        boot_ack: false,
        report_interval: publishedReportInterval,
        lastUpdated: new Date()
      };

      setDevicesData(prev => ({
        ...prev,
        [deviceKey]: {
          ...prev[deviceKey],
          deviceConfig: {
            ...prev[deviceKey]?.deviceConfig,
            ...updatedDeviceConfig,
          },
        }
      }));

      if (deviceKey === selectedExternalKeyRef.current) {
        setDeviceConfig(prev => ({
          ...prev,
          ...updatedDeviceConfig,
        }));
      }
    }
    return success;
  };

  // ── Helper: Clear cached telemetry data on reboot without logging out user ──
  const clearDeviceCacheOnReboot = async (deviceKey) => {
    try {
      const allKeys = await AsyncStorage.getAllKeys();
      const preservedKeys = new Set([
        "authToken",
        "isAuthenticated",
        "cropsAdmin",
        "Username",
        "profile_id",
        "org_id",
        "group_id",
        "user_id",
        "userIntent",
        "hasSeenOnboarding",
        "isSignupFlow",
        "things",
        "external_key",
        "publisher_id",
        "active_device_id",
        "selected_device_id",
        "selected_device_name",
        "selected_external_key",
        "registered_devices",
        "devices_list",
        "available_devices",
        "theme",
        "sound_setting",
        "vibration_setting",
      ]);

      const keysToRemove = allKeys.filter(key => {
        if (preservedKeys.has(key)) return false;
        return (
          key.startsWith("dashboard_sensor_data_") ||
          key.startsWith("dashboard_actuator_data_") ||
          key.startsWith("device_timings_") ||
          key.startsWith("historical_") ||
          key.startsWith("sensor_history_") ||
          key.startsWith("pump_history_") ||
          key.startsWith("crop_history_") ||
          key.startsWith("actuator_state_") ||
          key.startsWith("alerts_") ||
          key === "last_mqtt_data_snapshot" ||
          key === "devices_data" ||
          key === "no_device_popup_shown"
        );
      });

      if (keysToRemove.length > 0) {
        await AsyncStorage.multiRemove(keysToRemove);
        console.log(`🧹 [Reboot] Cleared ${keysToRemove.length} cached data keys from AsyncStorage:`, keysToRemove);
      }
    } catch (err) {
      console.error("❌ Error clearing device cache on reboot:", err);
    }
  };

  // ── publishReboot ──
  const publishReboot = async (deviceKey) => {
    if (!deviceKey) {
      console.log("⚠️ No device key for reboot");
      return false;
    }
    const previousConfig = devicesData[deviceKey]?.deviceConfig || {};
    // One-shot BootAck: true only for this reboot payload
    const payload = buildConfigPayload(deviceKey, { boot_ack: true }, previousConfig);
    const success = await publish(`/messages/${deviceKey}/cfg`, JSON.stringify(payload));
    if (success) {
      console.log(`✅ Reboot command sent to ${deviceKey}`);

      // Clear cached data from AsyncStorage (preserving user login and auth session)
      await clearDeviceCacheOnReboot(deviceKey);

      // Mark device offline while it restarts
      markDeviceOffline(deviceKey);

      // Clean local in-memory device state; explicitly reset boot_ack to false
      setDevicesData(prev => ({
        ...prev,
        [deviceKey]: {
          ...prev[deviceKey],
          deviceConfig: { ...previousConfig, boot_ack: false, lastUpdated: new Date() },
          sensorData: { ...DEFAULT_SENSOR_DATA },
          actuatorStatus: { ...DEFAULT_ACTUATOR_STATUS },
          deviceStatusFlags: getDefaultDeviceStatus(),
          cleanTankStatus: false,
        }
      }));

      if (deviceKey === selectedExternalKeyRef.current) {
        setSensorData(DEFAULT_SENSOR_DATA);
        setActuatorStatus(DEFAULT_ACTUATOR_STATUS);
        setDeviceStatusFlags(getDefaultDeviceStatus());
        setDeviceConfig(prev => ({ ...prev, boot_ack: false, lastUpdated: new Date() }));
      }
    }
    return success;
  };

  // ── Main Init Effect ──
  useEffect(() => {
    isMountedRef.current = true;
    const init = async () => {
      if (authLoading) {
        setIsReady(true);
        return;
      }

      if (isSignupFlow) {
        console.log("⏳ Signup flow active - MQTT will initialize after signup completes");
        setIsReady(true);
        return;
      }

      if (isAuthenticated && token) {
        await loadSavedDevice();
        if (!hasInitializedRef.current) {
          await initializeMqtt();
        }
      } else {
        if (hasInitializedRef.current || mqttClient) {
          await cleanupMqtt();
          hasInitializedRef.current = false;
        }
        setExternalKey(null);
        setIsReady(true);
        setIsConnected(false);
        setConnectionState('idle');
      }
    };
    init();
    return () => {
      isMountedRef.current = false;
    };
  }, [isAuthenticated, token, authLoading, isSignupFlow]);

  // ── loadSavedDevice ──
  const loadSavedDevice = async () => {
    try {
      const savedKey = await AsyncStorage.getItem(STORAGE_KEYS.EXTERNAL_KEY);
      const savedDeviceId = await AsyncStorage.getItem(STORAGE_KEYS.ACTIVE_DEVICE_ID);
      const savedSelectedDeviceId = await AsyncStorage.getItem(STORAGE_KEYS.SELECTED_DEVICE_ID);
      const savedSelectedDeviceName = await AsyncStorage.getItem(STORAGE_KEYS.SELECTED_DEVICE_NAME);
      const savedSelectedExtKey = await AsyncStorage.getItem(STORAGE_KEYS.SELECTED_EXTERNAL_KEY);

      const savedReportInterval = await AsyncStorage.getItem(STORAGE_KEYS.REPORT_INTERVAL);
      let interval = 180;
      if (savedReportInterval) {
        const parsed = parseInt(savedReportInterval, 10);
        if (!isNaN(parsed) && parsed > 0) {
          interval = parsed;
        }
      }
      setReportInterval(interval);
      console.log(`📦 Loaded report_interval: ${interval}s`);

      const devices = await loadAvailableDevices();
      for (const device of devices) {
        setDeviceTimeout(device.external_key, interval);
      }

      if (savedKey) {
        console.log("📦 Loaded saved external_key:", savedKey);
        setExternalKey(savedKey);
      }

      if (savedDeviceId) {
        console.log("📦 Loaded saved activeDeviceId:", savedDeviceId);
        setActiveDeviceId(savedDeviceId);
      }

      if (savedSelectedDeviceId) {
        setSelectedDeviceId(savedSelectedDeviceId);
      }
      if (savedSelectedDeviceName) {
        setSelectedDeviceName(savedSelectedDeviceName);
      } else {
        const matched = devices.find(d => d.id === savedSelectedDeviceId || d.external_key === savedSelectedExtKey);
        const fallbackName = matched?.name || matched?.device_name ||
          (savedSelectedDeviceId ? `Device ${savedSelectedDeviceId.slice(-4)}` : null);
        if (fallbackName) {
          setSelectedDeviceName(fallbackName);
          await AsyncStorage.setItem(STORAGE_KEYS.SELECTED_DEVICE_NAME, fallbackName);
        } else if (savedKey) {
          setSelectedDeviceName(`Device ${savedKey.slice(-6)}`);
        }
      }
      if (savedSelectedExtKey) {
        setSelectedExternalKey(savedSelectedExtKey);
      }

      return { savedKey, savedDeviceId };
    } catch (error) {
      console.error("❌ Error loading saved device:", error);
      return { savedKey: null, savedDeviceId: null };
    }
  };

  // ── reconnect ──
  const reconnect = async () => {
    console.log("🔄 Attempting to reconnect MQTT...");
    hasInitializedRef.current = false;
    await cleanupMqtt();
    await initializeMqtt();
  };

  // ── Context Value ──
  const contextValue = {
    devicesData,
    deviceConnectionStatus,
    deviceOnlineStatus,
    deviceCheckingStatus,
    deviceInitialLoadStatus,
    deviceInitialLoadComplete,
    availableDevices,
    subscribeToLiveData,
    getDeviceData,
    getDeviceStatus,
    isDeviceChecking,
    isDeviceInInitialLoad,
    connectToDevice,
    switchToDevice,
    requestDeviceStatus,
    requestStatusForAllDevices,
    quickStatusCheck,
    checkSingleDeviceStatus,
    publishActuatorStatus,
    acknowledgeBuzzer,
    publishSettings,
    publishTimings,
    publishCleanTank,
    publishConfig,
    publishReboot,
    forceRefreshData,

    getDeviceStatusOnce,
    getAllDevicesStatusOnce,
    getDeviceStatusSync,

    selectedDeviceId,
    selectedDeviceName,
    selectedExternalKey,
    selectDevice,
    clearSelectedDevice: async () => {
      // Reset selection state; allows auto-select logic to pick an online device.
      userChoseOfflineRef.current = false;
      setSelectedDeviceId(null);
      setSelectedDeviceName(null);
      setSelectedExternalKey(null);
      try {
        await AsyncStorage.removeItem(STORAGE_KEYS.SELECTED_DEVICE_ID);
        await AsyncStorage.removeItem(STORAGE_KEYS.SELECTED_DEVICE_NAME);
        await AsyncStorage.removeItem(STORAGE_KEYS.SELECTED_EXTERNAL_KEY);
      } catch (e) {
        console.error('❌ clearSelectedDevice storage error:', e);
      }
    },
    getSelectedDeviceId,
    getSelectedDeviceName,
    getSelectedExternalKey,
    getSelectedDeviceData,
    getSelectedDeviceSensorData,
    getSelectedDeviceActuatorStatus,
    getSelectedDeviceCropSettings,
    getSelectedDeviceConfig,
    getSelectedDeviceStatusFlags,
    getSelectedDeviceTimings,
    getSelectedDeviceCleanTankStatus,
    getSelectedDeviceOnlineStatus,
    DEFAULT_TIMINGS,

    sensorData,
    actuatorStatus,
    cropSettings,
    deviceConfig,
    devices,
    deviceStatus,
    deviceStatusFlags,

    isConnected: Boolean(isConnected || isMqttConnected()),
    isReady,
    externalKey,
    hasReceivedData,
    isLiveData,
    connectionState,
    hasEverBeenOnline,
    reportInterval,
    timeoutDuration,
    activeDeviceId,
    isSwitchingDevice,
    isInitializing,
    isNetworkAvailable,

    publish,
    publishWithRetry: async (topic, msg, retries = 3) => publishWithRetry(topic, msg, retries),
    reconnect,
    forceReconnect,
    loadAvailableDevices,
    debugMqttState: () => {
      console.log("=== MQTT STATE DEBUG ===");
      console.log("mqttClient exists:", !!mqttClient);
      console.log("isConnected:", isConnected);
      console.log("connectionState:", connectionState);
      console.log("isResuming:", isResumingRef.current);
      console.log("appResumeProcessing:", appResumeProcessingRef.current);
      console.log("isNetworkAvailable:", isNetworkAvailable);
      console.log("availableDevices:", availableDevices.length);
      console.log("deviceOnlineStatus:", deviceOnlineStatus);
      console.log("statusCheckLocks:", Object.keys(statusCheckLockRef.current));
      console.log("=== END DEBUG ===");
    },
    toggleDeviceStatus: async (deviceKey, deviceName, status, timingOverrides = {}) => {
      const actuatorMap = {
        water_pump: "water_pump",
        water_ILvalve: "water_ILvalve",
        water_OLvalve: "water_OLvalve",
        nutrient_pump: "nutrient_pump",
        ac_stat: "ac_stat",
      };

      const actuatorKey = actuatorMap[deviceName];
      if (!actuatorKey) {
        console.log(`⚠️ Unknown device: ${deviceName}`);
        return false;
      }

      const currentData = devicesData[deviceKey] || {};
      const currentStatus = currentData.actuatorStatus || {};

      const updatedStatus = {
        ...currentStatus,
        [actuatorKey]: status,
        ...timingOverrides,
      };

      return await publishActuatorStatus(deviceKey, updatedStatus);
    },

    updateSensorData: (data) => setSensorData(prev => ({ ...prev, ...data, lastUpdated: new Date() })),
    updateActuatorStatus: (status) => setActuatorStatus(prev => ({ ...prev, ...status, lastUpdated: new Date() })),
    updateCropSettings: async (settings) => {
      if (!selectedExternalKey) return false;
      return await publishSettings(selectedExternalKey, { ...cropSettings, ...settings });
    },
    updateDeviceConfig: async (config) => {
      if (!selectedExternalKey) return false;
      return await publishConfig(selectedExternalKey, { ...deviceConfig, ...config });
    },
  };

  return (
    <MqttContext.Provider value={contextValue}>
      {children}
    </MqttContext.Provider>
  );
};

export const useMqtt = () => {
  const context = useContext(MqttContext);
  if (!context) throw new Error("useMqtt must be used within a MqttProvider");
  return context;
};