// Read models for the studio setup wizard (US-100).
export interface NamedRecord { id: string; name: string; createdAt: number }
export interface NamedRecordPage { items: NamedRecord[]; nextAfter: number | null }
