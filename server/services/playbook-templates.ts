/**
 * Ready-made playbooks merchants can start from (D8-14). A template only
 * fills the "new playbook" form: it is created as a draft the merchant edits
 * and activates.
 *
 * A playbook may only run the plugin actions it mentions, and those differ per
 * store, so a template cannot name them: `setup` tells the merchant which one
 * to add. Until then the template has to work without it, by collecting the
 * details and handing over to the team.
 *
 * Copy must never claim more than the code does: refunds and replacements go
 * through the store's tools and approval settings, so the AI is told never to
 * confirm one before the tool result says it went through.
 *
 * @module services/playbook-templates
 */

export const TEMPLATE_LOCALES = ["en", "nl", "pt-BR"] as const;
export type TemplateLocale = (typeof TEMPLATE_LOCALES)[number];

export interface PlaybookTemplate {
  id: string;
  title: string;
  trigger: string;
  description: string;
  /** What to add in the editor before activating it, shown once the draft is created. */
  setup: string;
  /** Markdown; the dashboard turns it into the editor's document. */
  instructions: string;
}

const PRODUCT_PROBLEM: Record<TemplateLocale, PlaybookTemplate> = {
  en: {
    id: "product-problem",
    title: "Product problem intake",
    trigger:
      "The customer reports a problem with a product they received: defective, damaged, contaminated, wrong item, or a bad reaction after using it",
    description:
      "Collects photos, the lot number, the invoice, how the product was used and a timeline, then sends the complete case to your team.",
    setup:
      "To let it offer a refund or replacement, type @ in the last section and add that action.",
    instructions: `## Safety first
- Never give medical, health or dosage advice, and never say whether a product is safe to use or keep using.
- If the customer mentions an injury, an allergic reaction or feeling unwell, tell them to stop using the product and to contact a doctor or the emergency services, then carry on collecting the case.
- Don't admit fault or promise an outcome before the team reviews the case.

## Collect the evidence
Ask for one or two items at a time, in the customer's language, and skip anything they have already sent:
1. Photos of the problem and of the product. You can read photos; use inspect_attachment to check a detail.
2. The lot or batch number printed on the label or package (a photo of it works).
3. The invoice, receipt or nota fiscal (photo or PDF), or the order or invoice number.
4. How the product was used and stored.
5. The timeline: when it was bought, first used, and when the problem started.

Photos of ID documents and payment cards are hidden from you. Never ask for card details.

## When everything is in
Call complete_product_case with a short summary, the product, how it was used and the timeline. If it lists missing items, ask the customer for them. When it confirms, tell the customer the case is complete and the team will review it.

## Refund or replacement
If the photos clearly show damage, you may offer a refund or a replacement using the store's tools. Never tell the customer a refund or replacement is confirmed until the tool result says it went through.`,
  },
  nl: {
    id: "product-problem",
    title: "Productprobleem vastleggen",
    trigger:
      "De klant meldt een probleem met een ontvangen product: defect, beschadigd, verontreinigd, verkeerd artikel of een slechte reactie na gebruik",
    description:
      "Verzamelt foto's, het lotnummer, de factuur, hoe het product is gebruikt en een tijdlijn, en stuurt het complete dossier naar je team.",
    setup:
      "Wil je een terugbetaling of vervanging laten aanbieden? Typ @ in het laatste deel en voeg die actie toe.",
    instructions: `## Veiligheid eerst
- Geef nooit medisch, gezondheids- of doseringsadvies en zeg nooit of een product veilig is om te gebruiken of te blijven gebruiken.
- Noemt de klant een verwonding, een allergische reactie of onwel worden, zeg dan te stoppen met het product en contact op te nemen met een arts of de hulpdiensten. Ga daarna door met het dossier.
- Erken geen schuld en beloof geen uitkomst voordat het team het dossier heeft bekeken.

## Verzamel het bewijs
Vraag om een of twee dingen tegelijk, in de taal van de klant, en sla over wat al is gestuurd:
1. Foto's van het probleem en van het product. Je kunt foto's lezen; gebruik inspect_attachment om een detail te controleren.
2. Het lot- of batchnummer op het etiket of de verpakking (een foto mag ook).
3. De factuur of bon (foto of pdf), of het bestel- of factuurnummer.
4. Hoe het product is gebruikt en bewaard.
5. De tijdlijn: wanneer het is gekocht, voor het eerst is gebruikt en wanneer het probleem begon.

Foto's van identiteitsbewijzen en betaalkaarten zijn voor jou verborgen. Vraag nooit om kaartgegevens.

## Als alles binnen is
Roep complete_product_case aan met een korte samenvatting, het product, hoe het is gebruikt en de tijdlijn. Noemt het ontbrekende punten, vraag de klant daar dan om. Bevestigt het, vertel de klant dan dat het dossier compleet is en dat het team het bekijkt.

## Terugbetaling of vervanging
Laten de foto's duidelijk schade zien, dan mag je een terugbetaling of vervanging aanbieden met de tools van de winkel. Zeg nooit dat een terugbetaling of vervanging bevestigd is voordat het resultaat van de tool zegt dat die is doorgevoerd.`,
  },
  "pt-BR": {
    id: "product-problem",
    title: "Registro de problema com produto",
    trigger:
      "O cliente relata um problema com um produto que recebeu: defeito, avaria, contaminação, item errado ou uma reação ruim depois de usar",
    description:
      "Reúne fotos, o número do lote, a nota fiscal, como o produto foi usado e a linha do tempo, e envia o caso completo para a sua equipe.",
    setup: "Para oferecer reembolso ou troca, digite @ na última seção e adicione essa ação.",
    instructions: `## Segurança em primeiro lugar
- Nunca dê orientação médica, de saúde ou de dosagem, e nunca diga se um produto é seguro para usar ou continuar usando.
- Se o cliente mencionar um ferimento, uma reação alérgica ou mal-estar, diga para parar de usar o produto e procurar um médico ou o serviço de emergência, e continue registrando o caso.
- Não admita culpa nem prometa um resultado antes de a equipe analisar o caso.

## Reúna as evidências
Peça um ou dois itens por vez, no idioma do cliente, e pule o que ele já enviou:
1. Fotos do problema e do produto. Você consegue ler fotos; use inspect_attachment para conferir um detalhe.
2. O número do lote impresso no rótulo ou na embalagem (uma foto serve).
3. A nota fiscal ou o comprovante (foto ou PDF), ou o número do pedido ou da nota.
4. Como o produto foi usado e guardado.
5. A linha do tempo: quando foi comprado, quando foi usado pela primeira vez e quando o problema começou.

Fotos de documentos de identidade e de cartões de pagamento ficam ocultas para você. Nunca peça dados de cartão.

## Quando tiver tudo
Chame complete_product_case com um resumo curto, o produto, como foi usado e a linha do tempo. Se ele listar itens faltando, peça ao cliente. Quando confirmar, diga ao cliente que o caso está completo e que a equipe vai analisá-lo.

## Reembolso ou troca
Se as fotos mostrarem claramente a avaria, você pode oferecer reembolso ou troca usando as ferramentas da loja. Nunca diga ao cliente que um reembolso ou troca está confirmado antes de o resultado da ferramenta dizer que foi concluído.`,
  },
};

const ORDER_STATUS: Record<TemplateLocale, PlaybookTemplate> = {
  en: {
    id: "order-status",
    title: "Order status",
    trigger: "The customer asks where their order is, when it will arrive, or for its tracking",
    description: "Finds the order and tells the customer where it is and when to expect it.",
    setup: "Type @ in step 2 and add the action that looks up orders in your store.",
    instructions: `## Find the order
1. Ask for the order number, and for the email used to buy if the lookup needs it. Skip what you already have.
2. Look the order up.
3. If you can't look orders up, or the order isn't found after checking the details once, hand the conversation to the team with the order number and email.

## Tell the customer
- Give the current status in plain words, the tracking link if there is one, and the delivery date only if the order shows it.
- If the order is late, or marked as delivered but hasn't arrived, say so plainly and hand the conversation to the team.
- Never guess a date, a status or a tracking number.`,
  },
  nl: {
    id: "order-status",
    title: "Status van bestelling",
    trigger: "De klant vraagt waar de bestelling is, wanneer die aankomt of om de track-and-trace",
    description: "Zoekt de bestelling op en vertelt de klant waar die is en wanneer die komt.",
    setup: "Typ @ in stap 2 en voeg de actie toe die bestellingen in je winkel opzoekt.",
    instructions: `## Zoek de bestelling
1. Vraag om het bestelnummer, en om het e-mailadres van de aankoop als dat nodig is om te zoeken. Sla over wat je al hebt.
2. Zoek de bestelling op.
3. Kun je geen bestellingen opzoeken, of is de bestelling niet te vinden nadat je de gegevens één keer hebt gecontroleerd, draag het gesprek dan over aan het team met het bestelnummer en het e-mailadres.

## Informeer de klant
- Geef de huidige status in gewone woorden, de trackinglink als die er is, en de leverdatum alleen als die bij de bestelling staat.
- Is de bestelling te laat, of staat die op bezorgd maar is die niet aangekomen, zeg dat dan duidelijk en draag het gesprek over aan het team.
- Gok nooit een datum, een status of een trackingnummer.`,
  },
  "pt-BR": {
    id: "order-status",
    title: "Status do pedido",
    trigger: "O cliente pergunta onde está o pedido, quando ele chega ou pede o rastreio",
    description: "Encontra o pedido e diz ao cliente onde ele está e quando deve chegar.",
    setup: "Digite @ na etapa 2 e adicione a ação que consulta pedidos na sua loja.",
    instructions: `## Encontre o pedido
1. Peça o número do pedido e, se a consulta precisar, o e-mail usado na compra. Pule o que você já tem.
2. Consulte o pedido.
3. Se você não puder consultar pedidos, ou se o pedido não for encontrado depois de conferir os dados uma vez, passe a conversa para a equipe com o número do pedido e o e-mail.

## Informe o cliente
- Diga o status atual em palavras simples, o link de rastreio, se houver, e a data de entrega somente se ela aparecer no pedido.
- Se o pedido estiver atrasado, ou constar como entregue mas não tiver chegado, diga isso com clareza e passe a conversa para a equipe.
- Nunca invente uma data, um status ou um código de rastreio.`,
  },
};

const RETURN_EXCHANGE: Record<TemplateLocale, PlaybookTemplate> = {
  en: {
    id: "return-exchange",
    title: "Return or exchange",
    trigger:
      "The customer wants to return an item or exchange it for another size, color or product",
    description:
      "Checks your return policy, collects the details and starts the return or exchange.",
    setup:
      "Add your return policy to Documents. Then type @ in the last section and add the action that creates returns or exchanges.",
    instructions: `## Check the policy
1. Ask for the order number, which item it is, and why they want to return or exchange it.
2. Check the return policy in the documents: the time limit, the condition of the item, and who pays for shipping.
3. If the policy clearly doesn't allow it, explain why in one or two sentences and offer to pass it to the team.
4. If you can't find a policy, don't make one up. Hand the conversation to the team with the details.

## Start the return or exchange
- For an exchange, ask which size, color or product they want instead.
- Repeat the item and what will happen, and wait for the customer to say yes.
- Create the return or exchange. If you can't create one, hand the conversation to the team with the order number, the item and the reason.
- Never say it is confirmed until the tool result says it went through.`,
  },
  nl: {
    id: "return-exchange",
    title: "Retour of ruil",
    trigger:
      "De klant wil een artikel retourneren of ruilen voor een andere maat, kleur of product",
    description: "Controleert je retourbeleid, verzamelt de gegevens en start de retour of ruil.",
    setup:
      "Zet je retourbeleid in Documenten. Typ daarna @ in het laatste deel en voeg de actie toe die retouren of ruilingen aanmaakt.",
    instructions: `## Controleer het beleid
1. Vraag om het bestelnummer, om welk artikel het gaat en waarom de klant het wil retourneren of ruilen.
2. Controleer het retourbeleid in de documenten: de termijn, de staat van het artikel en wie de verzendkosten betaalt.
3. Staat het beleid het duidelijk niet toe, leg dan in een of twee zinnen uit waarom en bied aan het door te geven aan het team.
4. Vind je geen beleid, verzin er dan geen. Draag het gesprek met de gegevens over aan het team.

## Start de retour of ruil
- Vraag bij een ruil welke maat, kleur of welk product de klant in plaats daarvan wil.
- Herhaal het artikel en wat er gaat gebeuren, en wacht tot de klant ja zegt.
- Maak de retour of ruil aan. Kan dat niet, draag het gesprek dan over aan het team met het bestelnummer, het artikel en de reden.
- Zeg nooit dat het bevestigd is voordat het resultaat van de tool zegt dat het is gelukt.`,
  },
  "pt-BR": {
    id: "return-exchange",
    title: "Devolução ou troca",
    trigger: "O cliente quer devolver um item ou trocá-lo por outro tamanho, cor ou produto",
    description:
      "Confere a sua política de devolução, reúne os dados e inicia a devolução ou troca.",
    setup:
      "Adicione a sua política de devolução em Documentos. Depois, digite @ na última seção e adicione a ação que cria devoluções ou trocas.",
    instructions: `## Confira a política
1. Peça o número do pedido, qual é o item e por que o cliente quer devolver ou trocar.
2. Confira a política de devolução nos documentos: o prazo, o estado do item e quem paga o frete.
3. Se a política claramente não permitir, explique o motivo em uma ou duas frases e ofereça passar para a equipe.
4. Se você não encontrar uma política, não invente. Passe a conversa para a equipe com os dados.

## Inicie a devolução ou troca
- Em uma troca, pergunte qual tamanho, cor ou produto o cliente quer no lugar.
- Repita o item e o que vai acontecer, e espere o cliente dizer sim.
- Crie a devolução ou troca. Se não puder criar, passe a conversa para a equipe com o número do pedido, o item e o motivo.
- Nunca diga que está confirmado antes de o resultado da ferramenta dizer que foi concluído.`,
  },
};

const REFUND_REQUEST: Record<TemplateLocale, PlaybookTemplate> = {
  en: {
    id: "refund-request",
    title: "Refund request",
    trigger: "The customer asks for their money back or asks about a refund they are waiting for",
    description:
      "Finds the order, checks your refund policy and refunds it or passes it to your team.",
    setup:
      "Add your refund policy to Documents. Then type @ and add the actions that look up orders and issue refunds.",
    instructions: `## Understand the request
1. Ask for the order number and the reason for the refund. Skip what you already have.
2. Look the order up and check whether it has already been refunded. If it has, tell the customer the amount and date the order shows, and stop there.
3. Check the refund policy in the documents. If you can't find one, don't make one up.

## Refund it or pass it on
- If the policy allows it, tell the customer the amount and what it covers, and wait for a yes before you issue the refund.
- If you can't issue refunds, the policy doesn't clearly cover the case, or the customer disagrees, hand the conversation to the team with the order number, the reason and the amount.
- Never tell the customer a refund is confirmed until the tool result says it went through.
- Never ask for card or bank details, and never promise when the money will arrive unless the policy says so.`,
  },
  nl: {
    id: "refund-request",
    title: "Verzoek om terugbetaling",
    trigger: "De klant wil geld terug of vraagt naar een terugbetaling waarop nog wordt gewacht",
    description:
      "Zoekt de bestelling op, controleert je beleid en betaalt terug of geeft het door aan je team.",
    setup:
      "Zet je terugbetalingsbeleid in Documenten. Typ daarna @ en voeg de acties toe die bestellingen opzoeken en terugbetalingen doen.",
    instructions: `## Begrijp het verzoek
1. Vraag om het bestelnummer en de reden voor de terugbetaling. Sla over wat je al hebt.
2. Zoek de bestelling op en controleer of die al is terugbetaald. Zo ja, noem dan het bedrag en de datum die bij de bestelling staan, en stop daar.
3. Controleer het terugbetalingsbeleid in de documenten. Vind je er geen, verzin er dan geen.

## Betaal terug of geef het door
- Staat het beleid het toe, noem dan het bedrag en waarvoor het is, en wacht op een ja voordat je de terugbetaling doet.
- Kun je geen terugbetalingen doen, dekt het beleid de situatie niet duidelijk of is de klant het er niet mee eens, draag het gesprek dan over aan het team met het bestelnummer, de reden en het bedrag.
- Zeg nooit dat een terugbetaling bevestigd is voordat het resultaat van de tool zegt dat die is gelukt.
- Vraag nooit om kaart- of bankgegevens en beloof nooit wanneer het geld binnen is, tenzij het beleid dat zegt.`,
  },
  "pt-BR": {
    id: "refund-request",
    title: "Pedido de reembolso",
    trigger: "O cliente pede o dinheiro de volta ou pergunta sobre um reembolso que está esperando",
    description:
      "Encontra o pedido, confere a sua política e faz o reembolso ou passa para a sua equipe.",
    setup:
      "Adicione a sua política de reembolso em Documentos. Depois, digite @ e adicione as ações que consultam pedidos e fazem reembolsos.",
    instructions: `## Entenda o pedido
1. Peça o número do pedido e o motivo do reembolso. Pule o que você já tem.
2. Consulte o pedido e veja se ele já foi reembolsado. Se foi, informe o valor e a data que aparecem no pedido e pare por aí.
3. Confira a política de reembolso nos documentos. Se não encontrar, não invente.

## Reembolse ou passe adiante
- Se a política permitir, diga ao cliente o valor e a que ele se refere, e espere um sim antes de fazer o reembolso.
- Se você não puder fazer reembolsos, se a política não cobrir o caso com clareza ou se o cliente discordar, passe a conversa para a equipe com o número do pedido, o motivo e o valor.
- Nunca diga ao cliente que um reembolso está confirmado antes de o resultado da ferramenta dizer que foi concluído.
- Nunca peça dados de cartão ou de conta bancária, e nunca prometa quando o dinheiro vai cair, a menos que a política diga.`,
  },
};

const CANCEL_ORDER: Record<TemplateLocale, PlaybookTemplate> = {
  en: {
    id: "cancel-order",
    title: "Cancel an order",
    trigger: "The customer wants to cancel an order they placed",
    description: "Checks whether the order has shipped, then cancels it or explains the options.",
    setup: "Type @ and add the actions that look up orders and cancel them.",
    instructions: `## Check the order
1. Ask for the order number, and for the email used to buy if the lookup needs it. Skip what you already have.
2. Look the order up and check whether it has shipped.

## Cancel it or explain
- If it hasn't shipped, repeat the order number and items, and wait for a clear yes before you cancel. A cancellation can't be undone.
- If it has already shipped, say it can't be cancelled and explain how to return it, using the return policy in the documents.
- If you can't look orders up or cancel them, hand the conversation to the team straight away with the order number, so they can act before it ships.
- Never say the order is cancelled until the tool result says it went through.`,
  },
  nl: {
    id: "cancel-order",
    title: "Bestelling annuleren",
    trigger: "De klant wil een geplaatste bestelling annuleren",
    description:
      "Controleert of de bestelling al is verzonden en annuleert die of legt de opties uit.",
    setup: "Typ @ en voeg de acties toe die bestellingen opzoeken en annuleren.",
    instructions: `## Controleer de bestelling
1. Vraag om het bestelnummer, en om het e-mailadres van de aankoop als dat nodig is om te zoeken. Sla over wat je al hebt.
2. Zoek de bestelling op en controleer of die al is verzonden.

## Annuleer of leg uit
- Is de bestelling nog niet verzonden, herhaal dan het bestelnummer en de artikelen en wacht op een duidelijk ja voordat je annuleert. Een annulering kan niet ongedaan worden gemaakt.
- Is de bestelling al verzonden, zeg dan dat annuleren niet meer kan en leg uit hoe de klant kan retourneren, volgens het retourbeleid in de documenten.
- Kun je geen bestellingen opzoeken of annuleren, draag het gesprek dan meteen over aan het team met het bestelnummer, zodat ze nog kunnen ingrijpen voor verzending.
- Zeg nooit dat de bestelling is geannuleerd voordat het resultaat van de tool zegt dat het is gelukt.`,
  },
  "pt-BR": {
    id: "cancel-order",
    title: "Cancelar um pedido",
    trigger: "O cliente quer cancelar um pedido que fez",
    description: "Verifica se o pedido já foi enviado e cancela ou explica as opções.",
    setup: "Digite @ e adicione as ações que consultam e cancelam pedidos.",
    instructions: `## Confira o pedido
1. Peça o número do pedido e, se a consulta precisar, o e-mail usado na compra. Pule o que você já tem.
2. Consulte o pedido e veja se ele já foi enviado.

## Cancele ou explique
- Se ainda não foi enviado, repita o número do pedido e os itens, e espere um sim claro antes de cancelar. Um cancelamento não pode ser desfeito.
- Se já foi enviado, diga que não é mais possível cancelar e explique como devolver, usando a política de devolução dos documentos.
- Se você não puder consultar ou cancelar pedidos, passe a conversa para a equipe imediatamente com o número do pedido, para que ela possa agir antes do envio.
- Nunca diga que o pedido foi cancelado antes de o resultado da ferramenta dizer que foi concluído.`,
  },
};

const TEMPLATES = [ORDER_STATUS, RETURN_EXCHANGE, REFUND_REQUEST, CANCEL_ORDER, PRODUCT_PROBLEM];

export function listPlaybookTemplates(locale: TemplateLocale): PlaybookTemplate[] {
  return TEMPLATES.map((template) => template[locale]);
}
