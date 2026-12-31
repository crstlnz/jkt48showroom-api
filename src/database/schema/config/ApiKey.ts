import type { Document } from 'mongoose'
import { Schema } from 'mongoose'
import { liveDB } from '@/database'

export interface ApiKey extends Document {
  keyHash: string
  keyEncrypted?: string | null
  keyPrefix: string
  name: string
  active: boolean
  expiresAt?: Date | null
  usageCount: number
  lastUsedAt?: Date | null
  lastUsedPath?: string | null
  lastUsedIp?: string | null
  note?: string
}

const ApiKeySchema = new Schema<ApiKey>(
  {
    keyHash: { type: String, required: true, unique: true, index: true },
    keyEncrypted: { type: String, default: null },
    keyPrefix: { type: String, required: true, trim: true, maxlength: 16 },
    name: { type: String, required: true, trim: true, maxlength: 100 },
    active: { type: Boolean, required: true, default: true, index: true },
    expiresAt: { type: Date, default: null },
    usageCount: { type: Number, required: true, default: 0 },
    lastUsedAt: { type: Date, default: null },
    lastUsedPath: { type: String, trim: true, maxlength: 200, default: null },
    lastUsedIp: { type: String, trim: true, maxlength: 100, default: null },
    note: { type: String, trim: true, maxlength: 300 },
  },
  { timestamps: true },
)

export const ApiKeyModel = liveDB.model<ApiKey>('ApiKey', ApiKeySchema, 'apikeys')
