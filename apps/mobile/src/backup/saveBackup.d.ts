/** Hands the backup file to the person: a download in the browser, the share sheet (Save to Files, AirDrop, iCloud Drive...) on a phone. Returns a short message about what happened. */
export declare function saveBackupFile(filename: string, text: string): Promise<string>;
