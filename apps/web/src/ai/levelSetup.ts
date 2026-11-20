import { createContext, useContext } from 'react';
import { SHIPPED_LEVELS, type LevelSetup } from './levels';

/**
 * Where the screens get the level tables, the bot factory and the withheld list from (app-search-bots). The default is the
 * shipped setup (no table, nothing withheld), so without a provider the screens behave exactly as before the levels existed;
 * a test provides its own setup (the tables are data, and shipped code holds none until a search bot is delivered).
 */
export const LevelSetupContext = createContext<LevelSetup>(SHIPPED_LEVELS);

export const useLevelSetup = (): LevelSetup => useContext(LevelSetupContext);
