
export enum VehicleState {
  Parked = 'Parked',
  Driving = 'Driving',
  Charging = 'Charging',
  Offline = 'Offline',
  Asleep = 'Asleep'
}

// Added DrivePathPoint to support trajectory path in DriveSession
export interface DrivePathPoint {
  ts: number; // Added timestamp for X-axis
  lat: number;
  lng: number;
  speed: number;
  soc: number;
  elevation: number;
}

// Added DriveSession interface for drive tracking
export interface DriveSession {
  id: string;
  startDate: string;
  endDate?: string;
  distance: number;
  duration: number;
  consumption: number;
  efficiency: number;
  startSoc: number;
  endSoc?: number;
  path: DrivePathPoint[];
}

// Added ChargeChartPoint for charging visualization
export interface ChargeChartPoint {
  time: string;
  timestamp: number;
  power: number;
  soc: number;
}

// Added ChargeSession interface for charging history
export interface ChargeSession {
  id: string;
  date: string;
  endDate?: string;
  location: string;
  latitude?: number;
  longitude?: number;
  addedKwh: number;
  startSoc: number;
  endSoc: number;
  duration: number;
  avgPower: number;
  maxPower: number;
  chartData: ChargeChartPoint[];
  /** Server-computed cost using the vehicle timezone and the real power curve. */
  serverCost?: number | null;
  currency?: string | null;
  /** Per-tariff-segment split of the server cost. */
  costBreakdown?: Array<{ rate: number; energyKwh: number; cost: number; minutes: number }>;
}

export interface TelemetryData {
  vehicleId?: string;
  timestamp: number;
  
  // Core (v.b.*)
  soc: number; 
  soh?: number; 
  capacityAh?: number; 
  rangeEst?: number; // Maps to xi3.v.b.range.bc
  rangeIdeal?: number;
  rangeFull?: number;
  
  // Driving (v.p.*)
  speed: number; 
  odometer: number; 
  tripDistance: number; // v.p.trip
  tripConsumptionAvg: number; // xi3.v.p.tripconsumption
  consumptionInst: number; // v.b.consumption
  motorRpm?: number; // v.m.rpm
  tripEnergyUsed?: number; // v.b.energy.used
  // Added direction property for map heading visualization
  direction?: number; 
  
  // Electrical
  power: number; // v.b.power
  voltage: number; 
  current: number; 
  voltage12v?: number; 
  current12v?: number; 
  
  // Charging (xi3.v.c.*)
  chargeState: string; 
  chargeKwh?: number;
  chargeTemp?: number;
  chargePilotA?: number; // xi3.v.c.pilotsignal
  chargePlugStatus?: string; // xi3.v.c.chargeplugstatus
  readyToCharge?: boolean; // xi3.v.c.readytocharge
  
  // Temps & Vent
  tempBattery: number;
  tempMotor: number;
  tempAmbient: number;
  insideTemp?: number;
  chargerTemp?: number; // v.c.temp
  ventMode?: string; // v.e.cabinintake
  acStatus?: boolean; // v.e.cooling
  
  // Location & GPS
  latitude: number;
  longitude: number;
  elevation: number;
  locationName?: string; // v.p.location
  gpsSats?: number;
  gpsQuality?: number; // v.p.gpssq
  /**
   * Whether the module currently has a GNSS fix.
   *
   * False means the module cannot see enough satellites to give a position, so
   * `latitude` / `longitude` are zero and the UI must not draw a map pin. The
   * server clears them rather than letting a stale coordinate through.
   */
  gpsFix?: boolean;
  
  // Status (v.e.*)
  gear?: string;
  locked?: boolean;
  carOn?: boolean;
  parkTime: number; // v.e.parktime
  driveTime: number; // v.e.drivetime
  lastUpdateAge: number; // xi3.s.age (mins)
  
  // Door Status (v.d.*)
  doorFL?: boolean;
  doorFR?: boolean;
  doorRL?: boolean;
  doorRR?: boolean;
  doorHood?: boolean;
  doorTrunk?: boolean;
  doorChargePort?: boolean;
  
  rawMetrics?: Record<string, any>;
  carMetrics?: Record<string, any>;

  /**
   * The server's verdict on whether these numbers can be treated as live.
   *
   * The BMW i3 stops answering on the OBD-II port once it is locked, so a
   * metric can be defined and hours old at the same time. The card renders
   * this instead of guessing, so a stale reading never looks live.
   */
  freshness?: { live: boolean; reason: string; ageSeconds: number | null };
  /** Server-side verdict on what the car is doing; mirrors worker/status.ts. */
  status?: VehicleStatus;
}

// --- DERIVED VEHICLE STATUS (server-derived, do not recompute in the UI) ---

export interface DoorMap {
  fl: boolean | null;
  fr: boolean | null;
  rl: boolean | null;
  rr: boolean | null;
  hood: boolean | null;
  trunk: boolean | null;
  chargePort: boolean | null;
}

export type ChargePhase = 'charging' | 'connected' | 'charged' | 'disconnected' | 'unknown';

export interface ChargeSignals {
  phase: ChargePhase;
  active: boolean;
  plugged: boolean | null;
  pilotA: number | null;
  cableCapacityA: number | null;
  readyToCharge: boolean | null;
  acCurrentA: number | null;
  gridPowerKw: number | null;
  batteryPowerKw: number | null;
  chargePowerKw: number | null;
  dc: boolean;
  evidence: string[];
}

export type VehicleActivity =
  | 'driving' | 'charging' | 'connected' | 'parked' | 'asleep' | 'offline';

/** The authoritative, server-derived state of the car at one instant. */
export interface VehicleStatus {
  ts: number;
  confidence: 'live' | 'last-known' | 'unknown';
  freshness: { live: boolean; reason: string; ageSeconds: number | null; gpsFix: boolean; satCount: number | null };
  activity: VehicleActivity;
  stateDurationS: number | null;
  pollerMode: number | null;
  carAwake: boolean;
  carOn: boolean;
  obdAlive: boolean | null;
  v3Connected: boolean | null;
  locked: boolean | null;
  doors: DoorMap;
  openDoors: string[];
  anyOpen: boolean;
  bodyStale: boolean;
  charging: ChargeSignals;
  signals: Record<string, string | number | boolean | null>;
}

// --- COST & TARIFF CONFIGURATION ---

export interface TariffSegment {
  startHour: number; // 0-23
  endHour: number;   // 0-23. If end < start, it implies crossing midnight (e.g. 22:00 - 06:00)
  rate: number;
}

export interface ChargingLocation {
  id: string;
  name: string; // e.g. "Home", "Office"
  isFlatRate: boolean;
  flatRate?: number;
  timeSlots?: TariffSegment[]; // For TOU
}

/**
 * What the cost calculator needs. Kept narrow on purpose: the database
 * connection and the AI provider settings used to live here too, and both
 * moved to the server.
 */
export interface OvmsConfig {
  vehicleId: string;
  vehicleName?: string;

  // Fallback rate when a session does not match any charging location.
  costPerKwh?: number;
  currency?: string;
  /** IANA timezone of the vehicle; tariff segments are in this local time. */
  timezone?: string;

  locations?: ChargingLocation[];
}
