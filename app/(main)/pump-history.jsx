// app/(main)/pump-history.jsx — Neat & Clean Equipment History & Control
import { Ionicons } from "@expo/vector-icons";
import { useLocalSearchParams } from "expo-router";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Animated,
  Dimensions,
  Modal,
  RefreshControl,
  ScrollView,
  StatusBar,
  StyleSheet,
  Switch,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import {
  InletValveIcon,
  OutletValveIcon,
  WaterPumpIcon,
} from "../../components/SvgIcons";
import LineChart from "../../components/LineChart";
import ZoomableChart from "../../components/ZoomableChart";
import { useMqtt } from "../../src/context/MqttContext";
import { useScroll, useScrollReset } from "../../src/context/ScrollContext";
import { useSystemMode } from "../../src/context/SystemModeContext";
import { useTheme } from "../../src/context/ThemContext";
import useLiveMqttWindow from "../../src/hooks/useLiveMqttWindow";
import {
  downsampleData,
  fetchAllSensorHistorical,
} from "../../src/services/senmlService";
import {
  parseDeviceStatus,
  parseEventMask,
} from "../../src/utils/deviceStatusParser";

const { width, height } = Dimensions.get("window");
const PAGE_SIZE = 10;
const MAX_GRAPH_POINTS = 200;
const MAX_TABLE_ROWS = 150;

const RANGE_DAYS = {
  "1h": 1 / 24,
  "1d": 1,
  "7d": 7,
  "30d": 30,
};

const RANGE_LABELS = {
  "1h": "Last 1h",
  "1d": "Last 24h",
  "7d": "Last 7d",
  "30d": "Last 30d",
};

const ZOOM_CHART_WIDTH = height - 80;
const ZOOM_CHART_HEIGHT = width - 60;

// ── 4 Supported Equipment Definitions ──
const ACTUATORS = [
  {
    id: "water_pump",
    key: "water_pump",
    eventKey: "waterPump",
    displayName: "Water Pump",
    shortName: "Water Pump",
    description: "Main water circulation pump",
    icon: "water-outline",
    svgIcon: WaterPumpIcon,
    accentColor: "#2E7D32",
    activeLabel: "ON",
    inactiveLabel: "OFF",
    activeVerb: "RUNNING",
    inactiveVerb: "STOPPED",
    category: "pump",
  },
  {
    id: "nutrient_pump",
    key: "nutrient_pump",
    eventKey: "nutrientPump",
    displayName: "Nutrient Pump",
    shortName: "Nutrient Pump",
    description: "Nutrient solution dosing pump",
    icon: "leaf-outline",
    svgIcon: WaterPumpIcon,
    accentColor: "#43A047",
    activeLabel: "ON",
    inactiveLabel: "OFF",
    activeVerb: "RUNNING",
    inactiveVerb: "STOPPED",
    category: "pump",
  },
  {
    id: "water_ILvalve",
    key: "water_ILvalve",
    eventKey: "inletValve",
    displayName: "Inlet Valve",
    shortName: "Inlet Valve",
    description: "Water reservoir inlet control valve",
    icon: "arrow-down-circle-outline",
    svgIcon: InletValveIcon,
    accentColor: "#0288D1",
    activeLabel: "OPEN",
    inactiveLabel: "CLOSED",
    activeVerb: "OPEN",
    inactiveVerb: "CLOSED",
    category: "valve",
  },
  {
    id: "water_OLvalve",
    key: "water_OLvalve",
    eventKey: "outletValve",
    displayName: "Outlet Valve",
    shortName: "Outlet Valve",
    description: "Water reservoir outlet drainage valve",
    icon: "arrow-up-circle-outline",
    svgIcon: OutletValveIcon,
    accentColor: "#FF9800",
    activeLabel: "OPEN",
    inactiveLabel: "CLOSED",
    activeVerb: "OPEN",
    inactiveVerb: "CLOSED",
    category: "valve",
  },
];

export default function PumpHistory() {
  const { theme } = useTheme();
  const safeTheme = theme || {
    colors: {
      background: "#fff",
      text: "#000",
      textSecondary: "#666",
      primary: "#2E7D32",
      surface: "#fff",
      surfaceVariant: "#f5f5f5",
      border: "#ddd",
      card: "#fff",
    },
  };

  const cardBg = safeTheme.colors.card || safeTheme.colors.surface || "#FFFFFF";
  const borderC = safeTheme.colors.border || "#E8E8E8";

  const { onScroll, headerHeight } = useScroll();
  const scrollRef = useRef(null);
  useScrollReset(scrollRef);

  const {
    getSelectedDeviceId,
    getSelectedExternalKey,
    selectedExternalKey,
    externalKey,
    availableDevices,
    getSelectedDeviceName,
    getSelectedDeviceActuatorStatus,
    isConnected,
    deviceOnlineStatus,
    publishActuatorStatus,
  } = useMqtt();

  const { isManualMode, switchToManual } = useSystemMode();

  // ── Navigation & Query Params ──
  const params = useLocalSearchParams();
  const routeActuator = params?.actuator || params?.type || params?.pump;
  const initialActuatorId = useMemo(() => {
    if (routeActuator && ACTUATORS.some((a) => a.id === routeActuator || a.key === routeActuator)) {
      return routeActuator;
    }
    return "water_pump";
  }, [routeActuator]);

  const [selectedActuatorId, setSelectedActuatorId] = useState(initialActuatorId);

  useEffect(() => {
    if (routeActuator && ACTUATORS.some((a) => a.id === routeActuator || a.key === routeActuator)) {
      setSelectedActuatorId(routeActuator);
    }
  }, [routeActuator]);

  const currentActuator = useMemo(() => {
    return ACTUATORS.find((a) => a.id === selectedActuatorId) || ACTUATORS[0];
  }, [selectedActuatorId]);

  const isPump = currentActuator.category === "pump";
  const selectedDeviceName = getSelectedDeviceName ? getSelectedDeviceName() : null;

  const actuatorStatus = getSelectedDeviceActuatorStatus();
  const deviceKey = selectedExternalKey || externalKey;

  const isDeviceOnline = useMemo(() => {
    if (!deviceKey) return false;
    return deviceOnlineStatus[deviceKey] === true;
  }, [deviceKey, deviceOnlineStatus]);

  const deviceLocked = !isConnected || !isDeviceOnline;

  // ── Local Control State ──
  const [isToggling, setIsToggling] = useState(false);
  const [toggleTimes, setToggleTimes] = useState({});
  const pulseAnim = useRef(new Animated.Value(1)).current;

  const isCurrentOn = Boolean(actuatorStatus?.[currentActuator.key]);
  const prevIsOn = useRef(isCurrentOn);

  useEffect(() => {
    if (prevIsOn.current !== isCurrentOn) {
      prevIsOn.current = isCurrentOn;
      Animated.sequence([
        Animated.timing(pulseAnim, { toValue: 1.025, duration: 120, useNativeDriver: true }),
        Animated.timing(pulseAnim, { toValue: 1, duration: 200, useNativeDriver: true }),
      ]).start();
    }
  }, [isCurrentOn, pulseAnim]);

  // ── History View States ──
  const [timeRange, setTimeRange] = useState("1d");
  const [activeTab, setActiveTab] = useState("table");
  const [allTableData, setAllTableData] = useState([]);
  const [tableSortOrder, setTableSortOrder] = useState("desc");
  const [graphData, setGraphData] = useState([]);
  const [currentPage, setCurrentPage] = useState(1);
  const [isTableLoading, setIsTableLoading] = useState(false);
  const [isGraphLoading, setIsGraphLoading] = useState(false);
  const [isZoomed, setIsZoomed] = useState(false);
  const [selectedPoint, setSelectedPoint] = useState(null);
  const [error, setError] = useState(null);

  // ── Real-time Rolling MQTT Window ──
  const livePumpRaw = useLiveMqttWindow({
    deviceKey,
    enabled: !!deviceKey,
    extractPoint: (parsed) => {
      let waterPump = null;
      let nutrientPump = null;
      let inletValve = null;
      let outletValve = null;

      const em =
        typeof parsed?.eventMask === "number"
          ? parsed.eventMask
          : typeof parsed?.EventMask === "number"
            ? parsed.EventMask
            : null;
      if (em !== null) {
        const parsedEm = parseEventMask(em);
        if (parsedEm.waterPump !== null) waterPump = parsedEm.waterPump;
        if (parsedEm.nutrientPump !== null) nutrientPump = parsedEm.nutrientPump;
        if (parsedEm.inletValve !== null) inletValve = parsedEm.inletValve;
        if (parsedEm.outletValve !== null) outletValve = parsedEm.outletValve;
      }

      if (typeof parsed?.water_pump === "boolean") waterPump = parsed.water_pump;
      if (typeof parsed?.nutrient_pump === "boolean") nutrientPump = parsed.nutrient_pump;
      if (typeof parsed?.water_ILvalve === "boolean") inletValve = parsed.water_ILvalve;
      if (typeof parsed?.water_OLvalve === "boolean") outletValve = parsed.water_OLvalve;

      const flags = parsed?.deviceStatusFlags;
      if (flags) {
        if (typeof flags.waterPump === "boolean") waterPump = flags.waterPump;
        if (typeof flags.nutrientPump === "boolean") nutrientPump = flags.nutrientPump;
        if (typeof flags.inletValve === "boolean") inletValve = flags.inletValve;
        if (typeof flags.outletValve === "boolean") outletValve = flags.outletValve;
      }

      if (
        waterPump === null &&
        nutrientPump === null &&
        inletValve === null &&
        outletValve === null
      ) {
        return null;
      }

      let eventTime = getDeviceAlignedNow();
      const rawTime = parsed?.time ?? parsed?.t ?? parsed?.timestamp;
      if (typeof rawTime === "number" && rawTime > 0) {
        if (rawTime > 1e16) {
          eventTime = Math.floor(rawTime / 1e6);
        } else if (rawTime < 1e11) {
          eventTime = rawTime * 1000;
        } else {
          eventTime = rawTime;
        }
      }

      return {
        time: eventTime,
        waterPump: !!waterPump,
        nutrientPump: !!nutrientPump,
        inletValve: !!inletValve,
        outletValve: !!outletValve,
      };
    },
  });

  const getDevicePublisherAndKey = useCallback(() => {
    const selectedDevId = getSelectedDeviceId?.();
    const selectedExtKey = getSelectedExternalKey?.();
    if (selectedDevId && availableDevices && Array.isArray(availableDevices)) {
      const device = availableDevices.find((d) => d.id === selectedDevId);
      if (device) {
        return {
          publisherId: device.id,
          externalKey: device.external_key || selectedExtKey,
        };
      }
    }
    return { publisherId: selectedDevId, externalKey: selectedExtKey };
  }, [getSelectedDeviceId, getSelectedExternalKey, availableDevices]);

  // Device timestamp on hardware has IST offset (+5.5 hrs) embedded into its raw epoch.
  // We align client-generated live events with the device's timeline so both match.
  const getDeviceAlignedNow = useCallback(() => Date.now() + 5.5 * 60 * 60 * 1000, []);

  // ── Fetch Historical Telemetry ──
  const fetchAllData = useCallback(async () => {
    setIsTableLoading(true);
    setIsGraphLoading(true);
    setError(null);
    try {
      const days = RANGE_DAYS[timeRange] || 1;
      const deviceNow = getDeviceAlignedNow();
      const toMs = deviceNow + 24 * 60 * 60 * 1000;
      const fromMs = deviceNow - days * 24 * 60 * 60 * 1000;
      const { publisherId, externalKey } = getDevicePublisherAndKey();

      const [devStatResult, eventMaskResult] = await Promise.all([
        fetchAllSensorHistorical({
          sensorKey: "deviceStatus",
          from: fromMs,
          to: toMs,
          pageSize: 500,
          publisherId,
          externalKey,
        }),
        fetchAllSensorHistorical({
          sensorKey: "eventMask",
          from: fromMs,
          to: toMs,
          pageSize: 500,
          publisherId,
          externalKey,
        }),
      ]);

      const eventsMap = new Map();

      if (devStatResult.success && Array.isArray(devStatResult.data)) {
        devStatResult.data
          .filter((d) => d.value != null)
          .forEach((d, idx) => {
            const parsed = parseDeviceStatus(d.value);
            eventsMap.set(d.time, {
              id: `devstat-${d.time}-${idx}`,
              time: d.time,
              waterPump: parsed.waterPump,
              nutrientPump: parsed.nutrientPump,
              inletValve: parsed.inletValve,
              outletValve: parsed.outletValve,
              source: "Telemetry Log",
              rawStatus: d.value,
              eventMask: null,
            });
          });
      }

      if (eventMaskResult.success && Array.isArray(eventMaskResult.data)) {
        eventMaskResult.data
          .filter((d) => d.value != null)
          .forEach((d, idx) => {
            const parsedEm = parseEventMask(d.value);
            const hasActuatorBit =
              parsedEm.waterPump !== null ||
              parsedEm.nutrientPump !== null ||
              parsedEm.inletValve !== null ||
              parsedEm.outletValve !== null;

            if (eventsMap.has(d.time)) {
              const existing = eventsMap.get(d.time);
              eventsMap.set(d.time, {
                ...existing,
                waterPump: parsedEm.waterPump !== null ? parsedEm.waterPump : existing.waterPump,
                nutrientPump: parsedEm.nutrientPump !== null ? parsedEm.nutrientPump : existing.nutrientPump,
                inletValve: parsedEm.inletValve !== null ? parsedEm.inletValve : existing.inletValve,
                outletValve: parsedEm.outletValve !== null ? parsedEm.outletValve : existing.outletValve,
                source: "Command Event",
                eventMask: d.value,
              });
            } else if (hasActuatorBit) {
              eventsMap.set(d.time, {
                id: `eventmask-${d.time}-${idx}`,
                time: d.time,
                waterPump: parsedEm.waterPump ?? false,
                nutrientPump: parsedEm.nutrientPump ?? false,
                inletValve: parsedEm.inletValve ?? false,
                outletValve: parsedEm.outletValve ?? false,
                source: "Command Event",
                rawStatus: null,
                eventMask: d.value,
              });
            }
          });
      }

      const events = Array.from(eventsMap.values());

      if (events.length > 0) {
        const sortedTable = [...events].sort((a, b) =>
          tableSortOrder === "asc" ? (a.time || 0) - (b.time || 0) : (b.time || 0) - (a.time || 0)
        );
        setAllTableData(sortedTable.slice(0, MAX_TABLE_ROWS));

        const graphPoints = events.map((e) => ({
          time: e.time,
          value: e[currentActuator.eventKey] ? 1 : 0,
        }));
        setGraphData(downsampleData(graphPoints, MAX_GRAPH_POINTS));
      } else {
        setAllTableData([]);
        setGraphData([]);
        if (!devStatResult.success && !eventMaskResult.success) {
          setError("Failed to fetch historical telemetry from server.");
        }
      }
    } catch (err) {
      console.error("Equipment history fetch error:", err);
      setError("Failed to load equipment history data");
      setAllTableData([]);
      setGraphData([]);
    } finally {
      setIsTableLoading(false);
      setIsGraphLoading(false);
    }
  }, [timeRange, currentActuator.eventKey, getDevicePublisherAndKey, tableSortOrder]);

  useEffect(() => {
    setCurrentPage(1);
    setSelectedPoint(null);
    fetchAllData();
  }, [fetchAllData]);

  const toggleTableSortOrder = useCallback(() => {
    setTableSortOrder((prevOrder) => {
      const nextOrder = prevOrder === "desc" ? "asc" : "desc";
      setAllTableData((prevData) =>
        [...prevData].sort((a, b) =>
          nextOrder === "asc" ? (a.time || 0) - (b.time || 0) : (b.time || 0) - (a.time || 0)
        )
      );
      return nextOrder;
    });
  }, []);

  // ── Merge Live Points with Table Data ──
  const displayTableData = useMemo(() => {
    const combined = [...allTableData];
    const seenTimes = new Set();
    allTableData.forEach((d) => {
      if (d.time) {
        seenTimes.add(Math.floor(d.time / 1500));
      }
    });

    if (livePumpRaw && livePumpRaw.length > 0) {
      livePumpRaw.forEach((lp, idx) => {
        const key = Math.floor((lp.time || 0) / 1500);
        if (!seenTimes.has(key)) {
          seenTimes.add(key);
          combined.push({
            id: `live-${lp.time}-${idx}`,
            time: lp.time || Date.now(),
            waterPump: lp.waterPump,
            nutrientPump: lp.nutrientPump,
            inletValve: lp.inletValve,
            outletValve: lp.outletValve,
            source: "Live Telemetry",
            rawStatus: null,
          });
        }
      });
    }

    // Ensure immediate live state is visible if current live state differs from newest record
    if (actuatorStatus && typeof actuatorStatus[currentActuator.key] === "boolean") {
      const currentActVal = Boolean(actuatorStatus[currentActuator.key]);
      const actUpdatedMs = actuatorStatus.lastUpdated
        ? new Date(actuatorStatus.lastUpdated).getTime()
        : null;

      const sortedDesc = [...combined].sort((a, b) => (b.time || 0) - (a.time || 0));
      const latestEvent = sortedDesc[0];

      if (latestEvent) {
        const latestVal = Boolean(latestEvent[currentActuator.eventKey]);
        if (latestVal !== currentActVal) {
          const liveTime = actUpdatedMs && actUpdatedMs > (latestEvent.time || 0) ? actUpdatedMs : getDeviceAlignedNow();
          combined.push({
            id: `live-current-state-${liveTime}`,
            time: liveTime,
            waterPump: Boolean(actuatorStatus.water_pump),
            nutrientPump: Boolean(actuatorStatus.nutrient_pump),
            inletValve: Boolean(actuatorStatus.water_ILvalve),
            outletValve: Boolean(actuatorStatus.water_OLvalve),
            source: "Live State",
            rawStatus: null,
          });
        }
      } else {
        const liveNow = getDeviceAlignedNow();
        combined.push({
          id: `live-current-state-${liveNow}`,
          time: liveNow,
          waterPump: Boolean(actuatorStatus.water_pump),
          nutrientPump: Boolean(actuatorStatus.nutrient_pump),
          inletValve: Boolean(actuatorStatus.water_ILvalve),
          outletValve: Boolean(actuatorStatus.water_OLvalve),
          source: "Live State",
          rawStatus: null,
        });
      }
    }

    return combined.sort((a, b) =>
      tableSortOrder === "asc" ? (a.time || 0) - (b.time || 0) : (b.time || 0) - (a.time || 0)
    );
  }, [allTableData, livePumpRaw, tableSortOrder, actuatorStatus, currentActuator.key, currentActuator.eventKey, getDeviceAlignedNow]);

  // Synchronize graph data with table data (including live points)
  useEffect(() => {
    if (displayTableData.length > 0) {
      const chronological = [...displayTableData].sort((a, b) => (a.time || 0) - (b.time || 0));
      const graphPoints = chronological.map((e) => ({
        time: e.time,
        value: e[currentActuator.eventKey] ? 1 : 0,
      }));
      setGraphData(downsampleData(graphPoints, MAX_GRAPH_POINTS));
    }
  }, [displayTableData, currentActuator.eventKey]);

  // Client-side pagination
  const tableTotal = displayTableData.length;
  const totalPages = Math.max(1, Math.ceil(tableTotal / PAGE_SIZE));
  const safePage = Math.min(currentPage, totalPages);
  const pageData = displayTableData.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);
  const startIndex = tableTotal > 0 ? (safePage - 1) * PAGE_SIZE + 1 : 0;
  const endIndex = Math.min(safePage * PAGE_SIZE, tableTotal);

  // ── Pump-Only Interactive Toggle ──
  const handleToggle = useCallback(
    async (actuator, nextValue) => {
      // Valves do not have switch controls
      if (actuator.category !== "pump") return;

      if (!deviceKey) {
        Alert.alert("Error", "No device selected");
        return;
      }
      if (!isManualMode) {
        Alert.alert(
          "🤖 AUTO Mode Active",
          `Cannot control "${actuator.displayName}" while system is in AUTO mode.\n\nSwitch to MANUAL mode now?`,
          [
            { text: "No", style: "cancel" },
            {
              text: "Switch to Manual",
              onPress: async () => {
                try {
                  await switchToManual();
                } catch (e) {
                  console.error("Failed to switch to manual:", e);
                }
              },
            },
          ]
        );
        return;
      }
      if (deviceLocked) {
        Alert.alert(
          "Device Not Ready",
          !isDeviceOnline
            ? "Device is offline. Please wait for device to reconnect."
            : "Device connection is not ready. Please wait."
        );
        return;
      }

      setIsToggling(true);
      const timeStr = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      try {
        const currentPending = {
          water_pump: actuatorStatus?.water_pump ?? false,
          nutrient_pump: actuatorStatus?.nutrient_pump ?? false,
          water_ILvalve: actuatorStatus?.water_ILvalve ?? false,
          water_OLvalve: actuatorStatus?.water_OLvalve ?? false,
          ac_stat: actuatorStatus?.ac_stat ?? false,
          led: actuatorStatus?.led ?? false,
          dimming: actuatorStatus?.dimming ?? 0,
          BUZ_ACK: false,
          [actuator.key]: nextValue,
        };

        const success = await publishActuatorStatus(deviceKey, currentPending);
        if (success) {
          setToggleTimes((prev) => ({ ...prev, [actuator.id]: timeStr }));
          const toggleEventTime = getDeviceAlignedNow();
          const newLiveEvent = {
            id: `manual-toggle-${toggleEventTime}`,
            time: toggleEventTime,
            waterPump: actuator.key === "water_pump" ? nextValue : (actuatorStatus?.water_pump ?? false),
            nutrientPump: actuator.key === "nutrient_pump" ? nextValue : (actuatorStatus?.nutrient_pump ?? false),
            inletValve: actuator.key === "water_ILvalve" ? nextValue : (actuatorStatus?.water_ILvalve ?? false),
            outletValve: actuator.key === "water_OLvalve" ? nextValue : (actuatorStatus?.water_OLvalve ?? false),
            source: "App Toggle",
            rawStatus: null,
          };
          setAllTableData((prev) => [newLiveEvent, ...prev]);
        }
      } catch (err) {
        console.error("Failed to toggle actuator:", err);
      } finally {
        setIsToggling(false);
      }
    },
    [deviceKey, isManualMode, switchToManual, deviceLocked, isDeviceOnline, actuatorStatus, publishActuatorStatus, getDeviceAlignedNow]
  );

  const formatTime = (ms) => {
    if (!ms) return "--";
    let validMs = ms;
    if (typeof validMs === "number") {
      if (validMs > 1e16) validMs = Math.floor(validMs / 1e6); // nanoseconds to ms
      else if (validMs < 1e11) validMs = validMs * 1000; // seconds to ms
    }
    const d = new Date(validMs);
    if (isNaN(d.getTime())) return "--";
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    // Device timestamp is already fixed to IST; use UTC methods to prevent double-applying timezone offset
    const day = String(d.getUTCDate()).padStart(2, "0");
    const month = months[d.getUTCMonth()];
    let hours = d.getUTCHours();
    const minutes = String(d.getUTCMinutes()).padStart(2, "0");
    const ampm = hours >= 12 ? "PM" : "AM";
    hours = hours % 12 || 12;
    const formattedHours = String(hours).padStart(2, "0");
    return `${day} ${month}, ${formattedHours}:${minutes} ${ampm}`;
  };

  const SvgIcon = currentActuator.svgIcon;
  const statusColor = isCurrentOn ? currentActuator.accentColor : "#757575";

  return (
    <>
      <ScrollView
        ref={scrollRef}
        style={[styles.container, { backgroundColor: safeTheme.colors.background }]}
        contentContainerStyle={{ paddingTop: headerHeight, paddingBottom: 40 }}
        onScroll={onScroll}
        scrollEventThrottle={16}
        refreshControl={
          <RefreshControl
            refreshing={isTableLoading && isGraphLoading}
            onRefresh={fetchAllData}
            tintColor={safeTheme.colors.primary}
            colors={[safeTheme.colors.primary]}
          />
        }
        showsVerticalScrollIndicator={false}
      >
        {/* ── CLEAN HEADER ── */}
        <View style={styles.header}>
          <Text style={[styles.title, { color: safeTheme.colors.text }]}>
            Equipment History
          </Text>
          <Text style={[styles.subtitle, { color: safeTheme.colors.textSecondary }]}>
            {selectedDeviceName ? `${selectedDeviceName} • ` : ""}Telemetry timeline
          </Text>
        </View>

        {/* ── 4 EQUIPMENT SELECTOR PILLS ── */}
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.selectorRow}
        >
          {ACTUATORS.map((act) => {
            const isSelected = act.id === selectedActuatorId;
            const actOn = Boolean(actuatorStatus?.[act.key]);
            const ActIcon = act.svgIcon;

            return (
              <TouchableOpacity
                key={act.id}
                style={[
                  styles.selectorChip,
                  {
                    backgroundColor: isSelected ? `${act.accentColor}18` : cardBg,
                    borderColor: isSelected ? act.accentColor : borderC,
                  },
                ]}
                onPress={() => setSelectedActuatorId(act.id)}
                activeOpacity={0.7}
              >
                <View style={styles.selectorChipIcon}>
                  {ActIcon ? (
                    <ActIcon
                      active={actOn}
                      size={18}
                      color={isSelected ? act.accentColor : safeTheme.colors.textSecondary}
                    />
                  ) : (
                    <Ionicons
                      name={act.icon}
                      size={16}
                      color={isSelected ? act.accentColor : safeTheme.colors.textSecondary}
                    />
                  )}
                </View>
                <Text
                  style={[
                    styles.selectorChipText,
                    {
                      color: isSelected ? act.accentColor : safeTheme.colors.text,
                      fontWeight: isSelected ? "700" : "500",
                    },
                  ]}
                >
                  {act.shortName}
                </Text>
                <View
                  style={[
                    styles.selectorChipDot,
                    { backgroundColor: actOn ? act.accentColor : "#BDBDBD" },
                  ]}
                />
              </TouchableOpacity>
            );
          })}
        </ScrollView>

        {/* ── TOP EQUIPMENT CARD ── */}
        <View style={styles.cardContainer}>
          <Animated.View
            style={[
              styles.card,
              {
                backgroundColor: cardBg,
                borderColor: isCurrentOn ? `${currentActuator.accentColor}55` : borderC,
                borderWidth: isCurrentOn ? 1.5 : 1,
                transform: [{ scale: pulseAnim }],
              },
            ]}
          >
            <TouchableOpacity
              style={styles.cardMain}
              activeOpacity={isPump ? 0.75 : 1}
              onPress={isPump ? () => handleToggle(currentActuator, !isCurrentOn) : undefined}
              disabled={!isPump || isToggling}
            >
              <View
                style={[
                  styles.iconCircle,
                  {
                    backgroundColor: `${statusColor}14`,
                  },
                ]}
              >
                {SvgIcon ? (
                  <SvgIcon
                    active={isCurrentOn}
                    size={34}
                    color={currentActuator.accentColor}
                    status="normal"
                  />
                ) : (
                  <Ionicons
                    name={isCurrentOn ? currentActuator.icon : `${currentActuator.icon}-outline`}
                    size={24}
                    color={statusColor}
                  />
                )}
              </View>

              <View style={styles.cardInfo}>
                <Text style={[styles.cardName, { color: safeTheme.colors.text }]}>
                  {currentActuator.displayName}
                </Text>
                <Text style={[styles.cardDesc, { color: safeTheme.colors.textSecondary }]}>
                  {currentActuator.description}
                </Text>

                <View style={styles.cardMeta}>
                  <View style={[styles.statusChip, { backgroundColor: `${statusColor}16` }]}>
                    <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
                    <Text style={[styles.statusText, { color: statusColor }]}>
                      {isToggling
                        ? "Sending..."
                        : isCurrentOn
                        ? currentActuator.activeVerb
                        : currentActuator.inactiveVerb}
                    </Text>
                  </View>

                  {(toggleTimes[currentActuator.id] || displayTableData[0]?.time) && (
                    <Text style={[styles.timeText, { color: safeTheme.colors.textSecondary }]}>
                      {toggleTimes[currentActuator.id] ||
                        (displayTableData[0]?.time ? formatTime(displayTableData[0].time).split(", ")[1] : "")}
                    </Text>
                  )}
                </View>
              </View>

              {/* Only show switch for PUMPS, NOT for valves! */}
              <View style={styles.cardRight} pointerEvents="box-none">
                {isPump ? (
                  <Switch
                    value={isCurrentOn}
                    onValueChange={(nextValue) => handleToggle(currentActuator, nextValue)}
                    trackColor={{ false: "#E0E0E0", true: `${currentActuator.accentColor}60` }}
                    thumbColor={isToggling ? "#BDBDBD" : isCurrentOn ? currentActuator.accentColor : "#FAFAFA"}
                    disabled={deviceLocked || isToggling}
                    style={styles.largeSwitch}
                  />
                ) : (
                  <View
                    style={[
                      styles.valveStateBadge,
                      {
                        backgroundColor: `${statusColor}16`,
                        borderColor: `${statusColor}35`,
                      },
                    ]}
                  >
                    <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
                    <Text style={[styles.valveStateText, { color: statusColor }]}>
                      {isCurrentOn ? currentActuator.activeLabel : currentActuator.inactiveLabel}
                    </Text>
                  </View>
                )}
              </View>
            </TouchableOpacity>
          </Animated.View>
        </View>

        {/* ── TIME RANGE FILTERS ── */}
        <View style={styles.timeRangeContainer}>
          {["1h", "1d", "7d", "30d"].map((range) => (
            <TouchableOpacity
              key={range}
              style={[
                styles.timeRangeButton,
                timeRange === range
                  ? {
                      backgroundColor: currentActuator.accentColor,
                      borderColor: currentActuator.accentColor,
                    }
                  : {
                      backgroundColor: cardBg,
                      borderColor: borderC,
                    },
              ]}
              onPress={() => setTimeRange(range)}
              activeOpacity={0.7}
            >
              <Text
                style={[
                  styles.timeRangeText,
                  {
                    color: timeRange === range ? "#FFF" : safeTheme.colors.textSecondary,
                  },
                ]}
              >
                {range === "1d" ? "24h" : range}
              </Text>
            </TouchableOpacity>
          ))}
        </View>

        {/* ── VIEW SWITCHER TABS (TABLE VS GRAPH) ── */}
        <View style={styles.tabSwitcherContainer}>
          <View style={[styles.tabSwitcher, { backgroundColor: safeTheme.colors.surfaceVariant }]}>
            <TouchableOpacity
              style={[
                styles.tabButton,
                activeTab === "table" && { backgroundColor: safeTheme.colors.surface },
              ]}
              onPress={() => setActiveTab("table")}
              activeOpacity={0.8}
            >
              <Ionicons
                name="list-outline"
                size={16}
                color={activeTab === "table" ? currentActuator.accentColor : safeTheme.colors.textSecondary}
              />
              <Text
                style={[
                  styles.tabButtonText,
                  {
                    color: activeTab === "table" ? currentActuator.accentColor : safeTheme.colors.textSecondary,
                    fontWeight: activeTab === "table" ? "700" : "500",
                  },
                ]}
              >
                Event Log Table
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[
                styles.tabButton,
                activeTab === "graph" && { backgroundColor: safeTheme.colors.surface },
              ]}
              onPress={() => setActiveTab("graph")}
              activeOpacity={0.8}
            >
              <Ionicons
                name="trending-up-outline"
                size={16}
                color={activeTab === "graph" ? currentActuator.accentColor : safeTheme.colors.textSecondary}
              />
              <Text
                style={[
                  styles.tabButtonText,
                  {
                    color: activeTab === "graph" ? currentActuator.accentColor : safeTheme.colors.textSecondary,
                    fontWeight: activeTab === "graph" ? "700" : "500",
                  },
                ]}
              >
                Visual Waveform
              </Text>
            </TouchableOpacity>
          </View>
        </View>

        {/* ── MAIN CONTENT CARD (TABLE OR GRAPH) ── */}
        <View style={[styles.contentCard, { backgroundColor: cardBg, borderColor: borderC }]}>
          {activeTab === "table" ? (
            isTableLoading ? (
              <View style={styles.placeholder}>
                <ActivityIndicator size="large" color={currentActuator.accentColor} />
                <Text style={[styles.placeholderText, { color: safeTheme.colors.textSecondary }]}>
                  Loading telemetry records…
                </Text>
              </View>
            ) : pageData.length > 0 ? (
              <>
                <View style={styles.tableHeader}>
                  <TouchableOpacity
                    style={{ flexDirection: "row", alignItems: "center", gap: 5, flex: 2 }}
                    onPress={toggleTableSortOrder}
                    activeOpacity={0.7}
                  >
                    <Text style={[styles.tableHeaderCell, { color: safeTheme.colors.textSecondary, flex: 0 }]}>
                      Timestamp
                    </Text>
                    <Ionicons
                      name={tableSortOrder === "desc" ? "arrow-down" : "arrow-up"}
                      size={12}
                      color={currentActuator.accentColor}
                    />
                    <View
                      style={{
                        backgroundColor: `${currentActuator.accentColor}18`,
                        paddingHorizontal: 6,
                        paddingVertical: 1,
                        borderRadius: 4,
                      }}
                    >
                      <Text style={{ fontSize: 9, color: currentActuator.accentColor, fontWeight: "700" }}>
                        {tableSortOrder === "desc" ? "Latest" : "Oldest"}
                      </Text>
                    </View>
                  </TouchableOpacity>

                  <Text
                    style={[
                      styles.tableHeaderCell,
                      styles.tableHeaderCellRight,
                      { color: safeTheme.colors.textSecondary },
                    ]}
                  >
                    State & Source
                  </Text>
                </View>

                {pageData.map((event, idx) => {
                  const isAct = Boolean(event[currentActuator.eventKey]);
                  const rowLabel = isAct ? currentActuator.activeLabel : currentActuator.inactiveLabel;
                  const rowColor = isAct ? currentActuator.accentColor : "#757575";

                  return (
                    <View
                      key={event.id || `${event.time}-${idx}`}
                      style={[
                        styles.tableRow,
                        idx % 2 === 1 && { backgroundColor: `${currentActuator.accentColor}05` },
                      ]}
                    >
                      <View style={{ flex: 2 }}>
                        <Text style={[styles.tableCell, { color: safeTheme.colors.text }]} numberOfLines={1}>
                          {formatTime(event.time)}
                        </Text>
                        <Text style={[styles.tableSubCell, { color: safeTheme.colors.textSecondary }]}>
                          {event.source || "Telemetry Log"}
                        </Text>
                      </View>

                      <View style={styles.tableValueCell}>
                        <View
                          style={[
                            styles.statePill,
                            {
                              backgroundColor: `${rowColor}16`,
                              borderColor: `${rowColor}30`,
                            },
                          ]}
                        >
                          <View style={[styles.statusDot, { backgroundColor: rowColor }]} />
                          <Text style={[styles.statePillText, { color: rowColor }]}>
                            {rowLabel}
                          </Text>
                        </View>
                      </View>
                    </View>
                  );
                })}

                {/* ── PAGINATION ── */}
                <View style={[styles.paginationFooter, { borderTopColor: borderC }]}>
                  <TouchableOpacity
                    style={[styles.pageButton, safePage <= 1 && { opacity: 0.35 }]}
                    disabled={safePage <= 1}
                    onPress={() => setCurrentPage(safePage - 1)}
                  >
                    <Ionicons name="chevron-back" size={16} color={currentActuator.accentColor} />
                    <Text style={[styles.pageButtonText, { color: currentActuator.accentColor }]}>
                      Prev
                    </Text>
                  </TouchableOpacity>

                  <View style={styles.pageInfo}>
                    <Text style={[styles.pageInfoText, { color: safeTheme.colors.text }]}>
                      Page {safePage} of {totalPages}
                    </Text>
                    <Text style={[styles.pageInfoSub, { color: safeTheme.colors.textSecondary }]}>
                      {tableTotal > 0 ? `${startIndex}-${endIndex} of ${tableTotal} logs` : "No records"}
                    </Text>
                  </View>

                  <TouchableOpacity
                    style={[styles.pageButton, safePage >= totalPages && { opacity: 0.35 }]}
                    disabled={safePage >= totalPages}
                    onPress={() => setCurrentPage(safePage + 1)}
                  >
                    <Text style={[styles.pageButtonText, { color: currentActuator.accentColor }]}>
                      Next
                    </Text>
                    <Ionicons name="chevron-forward" size={16} color={currentActuator.accentColor} />
                  </TouchableOpacity>
                </View>
              </>
            ) : (
              <View style={styles.placeholder}>
                <Ionicons name="water-outline" size={44} color={safeTheme.colors.textSecondary} />
                <Text style={[styles.placeholderText, { color: safeTheme.colors.textSecondary }]}>
                  No history events recorded for {currentActuator.displayName}
                </Text>
              </View>
            )
          ) : isGraphLoading ? (
            <View style={styles.placeholder}>
              <ActivityIndicator size="large" color={currentActuator.accentColor} />
              <Text style={[styles.placeholderText, { color: safeTheme.colors.textSecondary }]}>
                Rendering waveform graph…
              </Text>
            </View>
          ) : graphData.length > 0 ? (
            <View style={styles.graphWrapper}>
              <View style={styles.graphSummaryRow}>
                <View style={styles.graphSummaryLeft}>
                  <Text style={[styles.graphSummary, { color: safeTheme.colors.textSecondary }]}>
                    {graphData.length} data points · {currentActuator.displayName}
                  </Text>
                </View>

                <TouchableOpacity
                  onPress={() => setIsZoomed(true)}
                  style={[styles.zoomButton, { backgroundColor: `${currentActuator.accentColor}18` }]}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                >
                  <Ionicons name="expand-outline" size={15} color={currentActuator.accentColor} />
                  <Text style={[styles.zoomButtonText, { color: currentActuator.accentColor }]}>
                    Full View
                  </Text>
                </TouchableOpacity>
              </View>

              <View style={styles.chartArea}>
                <LineChart
                  data={graphData}
                  color={currentActuator.accentColor}
                  unit=""
                  width={width - 44}
                  height={240}
                  labelColor={safeTheme.colors.textSecondary}
                  xTitle="Time"
                  yTitle="State"
                  onPointPress={setSelectedPoint}
                  selectedPoint={selectedPoint}
                />
              </View>
            </View>
          ) : (
            <View style={styles.placeholder}>
              <Ionicons name="analytics-outline" size={44} color={safeTheme.colors.textSecondary} />
              <Text style={[styles.placeholderText, { color: safeTheme.colors.textSecondary }]}>
                No waveform data available for {currentActuator.displayName}
              </Text>
            </View>
          )}
        </View>

        {/* ── ERROR NOTICE ── */}
        {error && (
          <View style={styles.errorContainer}>
            <Text style={[styles.errorText, { color: "#F44336" }]}>{error}</Text>
            <TouchableOpacity onPress={fetchAllData} style={styles.retryButton}>
              <Text style={styles.retryText}>Retry</Text>
            </TouchableOpacity>
          </View>
        )}
      </ScrollView>

      {/* ── FULLSCREEN ZOOMABLE CHART MODAL ── */}
      <Modal
        visible={isZoomed}
        animationType="slide"
        presentationStyle="fullScreen"
        onRequestClose={() => setIsZoomed(false)}
      >
        <StatusBar hidden />
        <View style={[styles.zoomContainer, { backgroundColor: safeTheme.colors.background }]}>
          <View style={styles.zoomHeader}>
            <View style={styles.zoomHeaderLeft}>
              <Text style={[styles.zoomTitle, { color: safeTheme.colors.text }]}>
                {currentActuator.displayName} Timeline
              </Text>
              <Text style={[styles.zoomSubtitle, { color: safeTheme.colors.textSecondary }]}>
                {RANGE_LABELS[timeRange]} · {graphData.length} records
              </Text>
            </View>
            <TouchableOpacity
              onPress={() => setIsZoomed(false)}
              style={[styles.zoomCloseButton, { backgroundColor: safeTheme.colors.surface }]}
              hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
            >
              <Ionicons name="contract-outline" size={22} color={currentActuator.accentColor} />
            </TouchableOpacity>
          </View>

          <View style={[styles.zoomStatsRow, { backgroundColor: safeTheme.colors.surface }]}>
            <View style={styles.zoomStat}>
              <Text style={[styles.zoomStatLabel, { color: safeTheme.colors.textSecondary }]}>
                Equipment
              </Text>
              <Text style={[styles.zoomStatValue, { color: safeTheme.colors.text }]}>
                {currentActuator.displayName}
              </Text>
            </View>
            <View style={[styles.zoomStatDivider, { backgroundColor: safeTheme.colors.border }]} />
            <View style={styles.zoomStat}>
              <Text style={[styles.zoomStatLabel, { color: safeTheme.colors.textSecondary }]}>
                Points
              </Text>
              <Text style={[styles.zoomStatValue, { color: currentActuator.accentColor }]}>
                {graphData.length}
              </Text>
            </View>
            <View style={[styles.zoomStatDivider, { backgroundColor: safeTheme.colors.border }]} />
            <View style={styles.zoomStat}>
              <Text style={[styles.zoomStatLabel, { color: safeTheme.colors.textSecondary }]}>
                Range
              </Text>
              <Text style={[styles.zoomStatValue, { color: safeTheme.colors.text }]}>
                {RANGE_LABELS[timeRange]}
              </Text>
            </View>
          </View>

          <View style={styles.zoomChartWrapper}>
            <ZoomableChart
              chartWidth={ZOOM_CHART_WIDTH}
              chartHeight={ZOOM_CHART_HEIGHT}
              background={safeTheme.colors.background}
            >
              <LineChart
                data={graphData}
                color={currentActuator.accentColor}
                unit=""
                width={ZOOM_CHART_WIDTH}
                height={ZOOM_CHART_HEIGHT}
                labelColor={safeTheme.colors.textSecondary}
                xTitle="Time"
                yTitle="State"
                showGradient={true}
                showDots={graphData.length <= 80}
                onPointPress={setSelectedPoint}
                selectedPoint={selectedPoint}
              />
            </ZoomableChart>
          </View>

          <TouchableOpacity
            onPress={() => setIsZoomed(false)}
            style={[styles.zoomOutButton, { backgroundColor: currentActuator.accentColor }]}
          >
            <Ionicons name="contract-outline" size={18} color="#FFF" />
            <Text style={styles.zoomOutButtonText}>Close Full View</Text>
          </TouchableOpacity>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: { paddingHorizontal: 16, paddingTop: 14, paddingBottom: 8 },
  title: { fontSize: 24, fontWeight: "700", marginBottom: 3 },
  subtitle: { fontSize: 13 },

  // Selector Row
  selectorRow: {
    paddingHorizontal: 16,
    paddingVertical: 6,
    gap: 8,
    flexDirection: "row",
    alignItems: "center",
  },
  selectorChip: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 20,
    borderWidth: 1.5,
    gap: 6,
  },
  selectorChipIcon: { justifyContent: "center", alignItems: "center" },
  selectorChipText: { fontSize: 13 },
  selectorChipDot: { width: 7, height: 7, borderRadius: 3.5 },

  // Card
  cardContainer: {
    paddingHorizontal: 16,
    marginTop: 8,
    marginBottom: 14,
  },
  card: {
    borderRadius: 16,
    overflow: "hidden",
    elevation: 2,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 1.5 },
    shadowOpacity: 0.06,
    shadowRadius: 5,
  },
  cardMain: {
    flexDirection: "row",
    alignItems: "center",
    padding: 16,
    gap: 14,
  },
  iconCircle: {
    width: 52,
    height: 52,
    borderRadius: 26,
    justifyContent: "center",
    alignItems: "center",
  },
  cardInfo: { flex: 1 },
  cardName: { fontSize: 17, fontWeight: "700" },
  cardDesc: { fontSize: 12, marginTop: 2, marginBottom: 8 },
  cardMeta: { flexDirection: "row", alignItems: "center", gap: 10 },
  statusChip: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 12,
    gap: 5,
  },
  statusDot: { width: 7, height: 7, borderRadius: 3.5 },
  statusText: { fontSize: 11, fontWeight: "700", letterSpacing: 0.3 },
  timeText: { fontSize: 11 },
  cardRight: { justifyContent: "center", alignItems: "center" },
  largeSwitch: { transform: [{ scaleX: 1.05 }, { scaleY: 1.05 }] },
  valveStateBadge: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 20,
    borderWidth: 1.5,
    gap: 6,
  },
  valveStateText: {
    fontSize: 12,
    fontWeight: "700",
    letterSpacing: 0.3,
  },

  // Time Range
  timeRangeContainer: {
    flexDirection: "row",
    justifyContent: "center",
    gap: 8,
    paddingHorizontal: 16,
    marginBottom: 12,
  },
  timeRangeButton: {
    flex: 1,
    alignItems: "center",
    paddingVertical: 8,
    borderRadius: 18,
    borderWidth: 1.2,
  },
  timeRangeText: { fontSize: 13, fontWeight: "600" },

  // Tab Switcher
  tabSwitcherContainer: { paddingHorizontal: 16, marginBottom: 12 },
  tabSwitcher: {
    flexDirection: "row",
    borderRadius: 12,
    padding: 4,
  },
  tabButton: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 9,
    borderRadius: 10,
    gap: 6,
  },
  tabButtonText: { fontSize: 13 },

  // Content Card
  contentCard: {
    marginHorizontal: 16,
    borderRadius: 16,
    marginBottom: 16,
    overflow: "hidden",
    borderWidth: 1,
    minHeight: 220,
  },

  // Table
  tableHeader: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "rgba(0,0,0,0.03)",
    paddingVertical: 10,
    paddingHorizontal: 14,
    borderBottomWidth: 1,
    borderBottomColor: "rgba(0,0,0,0.06)",
  },
  tableHeaderCell: {
    fontSize: 11,
    fontWeight: "700",
    textTransform: "uppercase",
    letterSpacing: 0.5,
  },
  tableHeaderCellRight: { flex: 1, textAlign: "right" },
  tableRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 12,
    paddingHorizontal: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: "rgba(0,0,0,0.06)",
  },
  tableCell: { fontSize: 13, fontWeight: "600" },
  tableSubCell: { fontSize: 10, marginTop: 2 },
  tableValueCell: {
    flex: 1,
    flexDirection: "row",
    justifyContent: "flex-end",
    alignItems: "center",
  },
  statePill: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 12,
    borderWidth: 1,
    gap: 5,
  },
  statePillText: { fontSize: 12, fontWeight: "700" },

  paginationFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 12,
    paddingHorizontal: 14,
    borderTopWidth: 1,
  },
  pageButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderRadius: 8,
  },
  pageButtonText: { fontSize: 13, fontWeight: "700" },
  pageInfo: { alignItems: "center" },
  pageInfoText: { fontSize: 13, fontWeight: "600" },
  pageInfoSub: { fontSize: 11, marginTop: 1, opacity: 0.7 },

  // Graph
  graphWrapper: { padding: 14, gap: 10 },
  graphSummaryRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 4,
  },
  graphSummaryLeft: { flex: 1 },
  graphSummary: { fontSize: 12, fontWeight: "600" },
  zoomButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 14,
  },
  zoomButtonText: { fontSize: 12, fontWeight: "700" },
  chartArea: { width: "100%", alignItems: "center" },

  placeholder: {
    justifyContent: "center",
    alignItems: "center",
    minHeight: 200,
    padding: 16,
    gap: 8,
  },
  placeholderText: { fontSize: 14, fontWeight: "500", textAlign: "center" },

  // Error
  errorContainer: {
    marginHorizontal: 16,
    marginTop: 8,
    marginBottom: 12,
    padding: 12,
    backgroundColor: "#FFEBEE",
    borderRadius: 10,
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  errorText: { fontSize: 13, flex: 1 },
  retryButton: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    backgroundColor: "#F44336",
    borderRadius: 6,
  },
  retryText: { color: "#FFF", fontWeight: "600", fontSize: 12 },

  // Zoom Modal
  zoomContainer: { flex: 1, paddingTop: 40 },
  zoomHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingBottom: 12,
  },
  zoomHeaderLeft: { flex: 1 },
  zoomTitle: { fontSize: 20, fontWeight: "700" },
  zoomSubtitle: { fontSize: 12, marginTop: 2 },
  zoomCloseButton: {
    width: 40,
    height: 40,
    borderRadius: 20,
    justifyContent: "center",
    alignItems: "center",
  },
  zoomStatsRow: {
    flexDirection: "row",
    alignItems: "center",
    marginHorizontal: 16,
    padding: 14,
    borderRadius: 14,
    marginBottom: 16,
  },
  zoomStat: { flex: 1, alignItems: "center", gap: 4 },
  zoomStatLabel: { fontSize: 11, fontWeight: "500" },
  zoomStatValue: { fontSize: 15, fontWeight: "700" },
  zoomStatDivider: { width: 1, height: 30, opacity: 0.3 },
  zoomChartWrapper: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
  },
  zoomOutButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    marginHorizontal: 16,
    marginBottom: 40,
    paddingVertical: 14,
    borderRadius: 12,
  },
  zoomOutButtonText: { color: "#FFF", fontSize: 15, fontWeight: "600" },
});
