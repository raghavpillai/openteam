// Composer glyphs and button styles shared by the prompt input, its voice memo layer and the
// startup skeleton.
export const SECONDARY_ACTION_CLASS =
  "size-7 rounded-full bg-[#f0f0f0] text-[#696969] shadow-[inset_0_0_0_0.5px_rgba(20,20,20,0.10)] hover:bg-[#e9e9e9] hover:text-[#1f1f1f] disabled:opacity-100 dark:bg-[#3b3b3b] dark:text-[#a8a8a8] dark:shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.12)] dark:hover:bg-[#484848] dark:hover:text-[#fafafa]";
export const VOICE_ACTION_CLASS =
  "size-7 rounded-full bg-[#77777717] text-[#1414149c] shadow-[inset_0_0_0_0.5px_#1414141a] hover:bg-[#7777772b] hover:text-[#141414] disabled:opacity-40 dark:bg-[#7777772c] dark:text-[#fcfcfc8f] dark:shadow-[inset_0_0_0_0.5px_#fcfcfc1a] dark:hover:bg-[#77777752] dark:hover:text-[#fcfcfc]";

export function BotPlusIcon({ className }: { className?: string }) {
  return (
    <svg aria-hidden="true" className={className} fill="currentColor" viewBox="0 0 300 300">
      <path d="M150 281Q158 281 163.5 275.5Q169 270 169 263V169H263Q270 169 275.5 163.5Q281 158 281 150Q281 142 275.5 136.5Q270 131 263 131H169V38Q169 30 163.5 24.5Q158 19 150 19Q142 19 136.5 24.5Q131 30 131 37V131H38Q30 131 24.5 136.5Q19 142 19 150Q19 158 24.5 163.5Q30 169 38 169H131V263Q131 270 136.5 275.5Q142 281 150 281Z" />
    </svg>
  );
}

export function BotMicIcon({ className }: { className?: string }) {
  return (
    <svg aria-hidden="true" className={className} fill="currentColor" viewBox="0 0 300 300">
      <path
        d="M244 199Q249 199 252 195.5Q255 192 255 188V159Q255 138 247 119Q239 100 224.5 85Q210 70 190 62Q177 56 162 55V19Q162 14 158.5 10.5Q155 7 150 7Q145 7 141.5 10.5Q138 14 138 19V55Q123 56 110 62Q90 70 75.5 85Q61 100 53 119Q45 138 45 159V188Q45 192 48 195.5Q51 199 56 199Q61 199 64.5 195.5Q68 192 68 188V159Q68 143 74 128Q80 113 92 101.5Q104 90 119 83.5Q134 77 150 77Q166 77 181 83.5Q196 90 208 101.5Q220 113 226 128Q232 143 232 159V188Q232 192 235.5 195.5Q239 199 244 199ZM150 293Q170 293 184.5 278.5Q199 264 199 244V159Q199 139 184.5 124.5Q170 110 150 110Q130 110 115.5 124.5Q101 139 101 159V244Q101 264 115.5 278.5Q130 293 150 293Z"
        transform="translate(0 300) scale(1 -1)"
      />
    </svg>
  );
}

export function BotArrowUpIcon({ className }: { className?: string }) {
  return (
    <svg aria-hidden="true" className={className} fill="currentColor" viewBox="0 0 300 300">
      <path
        d="M138 277Q144 282 151 281.5Q158 281 163 276L257 182Q262 177 262 169Q262 161 257 155.5Q252 150 244 150Q236 150 230 155L169 217V38Q169 30 163.5 24.5Q158 19 150 19Q142 19 136.5 24.5Q131 30 131 37V217L70 155Q64 150 56 150Q48 150 42.5 155.5Q37 161 37.5 169Q38 177 43 182Z"
        transform="translate(0 300) scale(1 -1)"
      />
    </svg>
  );
}

export function BotReplyIcon({ className }: { className?: string }) {
  return (
    <svg aria-hidden="true" className={className} fill="currentColor" viewBox="0 0 300 300">
      <path
        d="M207 271Q211 274 215.5 274Q220 274 224 271L290 205Q293 202 293 197Q293 192 290 189L224 123Q220 120 215.5 120Q211 120 207.5 123Q204 126 204 131Q204 136 207 140L253 185H94Q77 185 62 176.5Q47 168 38.5 153.5Q30 139 30 122Q30 105 38.5 90.5Q47 76 62 67.5Q77 59 94 59H169Q174 59 177 55.5Q180 52 180 47Q180 42 177 38.5Q174 35 169 35H94Q70 35 50 46.5Q30 58 18.5 78Q7 98 7 121.5Q7 145 18.5 165Q30 185 50 197Q70 209 94 209H253L207 254Q204 258 204 262.5Q204 267 207 271Z"
        transform="translate(0 300) scale(1 -1)"
      />
    </svg>
  );
}

export function BotCloseIcon({ className }: { className?: string }) {
  return (
    <svg aria-hidden="true" className={className} fill="currentColor" viewBox="0 0 300 300">
      <path
        d="M235 252Q239 255 244 255Q249 255 252 252Q255 249 255 244Q255 239 252 235L167 150L252 65Q255 61 255 56Q255 51 252 48Q249 45 244 45Q239 45 235 48L150 133L65 48Q61 45 56 45Q51 45 48 48Q45 51 45 56Q45 61 48 65L133 150L48 235Q45 239 45 244Q45 249 48 252Q51 255 56 255Q61 255 65 252L150 167Z"
        transform="translate(0 300) scale(1 -1)"
      />
    </svg>
  );
}
