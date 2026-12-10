// D36 shared captions for the Desktop and Phone proposal groups. Nothing here is imported by production.
import type { TopicAgentPlace } from '../../topics/TopicAgent'

export const NOTES: Record<TopicAgentPlace, { variant: string; note: string }> = {
	line: {
		variant: 'A · vlastní řádek pod názvem',
		note: 'Když na tématu pracuje agent, má dlaždice pod názvem jasný řádek „Agent working · Helm Témata“ (název terminálu z Okeny) s běžícím indikátorem. Když Okena nejde přečíst, je tam šedé „Agent state unavailable“, nikdy „Quiet“. Hlavička tématu ukazuje totéž. Doporučuji: je to nejvýraznější věc na dlaždici a vejde se i dlouhý název terminálu.',
	},
	head: {
		variant: 'B · v řádku s názvem',
		note: 'Stejný štítek s indikátorem, ale vpravo v řádku s názvem místo slova „Agent“. Dlaždice zůstane nižší, ale dlouhý název tématu i terminálu se zkrátí.',
	},
}
